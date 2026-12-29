import {
  getAuthStatus,
  getHealthSeries,
  getLatestHealth,
  markTokenExpired,
  pollQrLogin,
  startQrLogin,
} from "./xiaomi.js";

const emptySchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const daysSchema = {
  type: "object",
  properties: {
    days: {
      type: "integer",
      minimum: 1,
      maximum: 30,
      default: 7,
      description: "查询天数，默认 7，最多 30。",
    },
  },
  additionalProperties: false,
};

export const TOOLS = [
  {
    name: "health_latest",
    description: "查询登录账号本人最新的睡眠、心率和步数快照；仅返回已有数据。",
    inputSchema: emptySchema,
  },
  {
    name: "health_sleep",
    description: "查询登录账号本人的每日睡眠序列。",
    inputSchema: daysSchema,
  },
  {
    name: "health_heart",
    description: "查询登录账号本人的每日心率序列。",
    inputSchema: daysSchema,
  },
  {
    name: "health_steps",
    description: "查询登录账号本人的每日步数序列。",
    inputSchema: daysSchema,
  },
  {
    name: "health_metric",
    description: "按 key 查询登录账号本人的每日序列，如 calories、intensity、valid_stand、spo2、stress、weight。",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "指标 key" },
        days: { type: "integer", minimum: 1, maximum: 30, default: 7 },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "health_auth_status",
    description: "仅报告凭证字段是否存在、状态和更新时间，不返回账号标识或凭证。",
    inputSchema: emptySchema,
  },
  {
    name: "health_login_start",
    description: "仅按本人请求发起登录，默认复用有效会话。force 仅用于本人要求换码。",
    inputSchema: {
      type: "object",
      properties: { force: { type: "boolean", default: false } },
      additionalProperties: false,
    },
  },
  {
    name: "health_login_poll",
    description: "单次等候确认，默认最多 25 秒。continuous 延长本次等待，不自动重试。",
    inputSchema: {
      type: "object",
      properties: { continuous: { type: "boolean", default: false } },
      additionalProperties: false,
    },
  },
];

function loginOptions(args, key) {
  if (Object.keys(args).some(k => k !== key) ||
      (Object.hasOwn(args, key) && typeof args[key] !== "boolean")) {
    throw new Error(key + " 必须是布尔值，且不能传入额外参数");
  }
  return { [key]: args[key] === true };
}

function parseDays(args) {
  if (args.days === undefined) return 7;
  if (!Number.isInteger(args.days) || args.days < 1 || args.days > 30) {
    throw new Error("days 必须是 1 到 30 的整数");
  }
  return args.days;
}

async function withAuthTracking(env, operation) {
  try {
    return await operation();
  } catch (error) {
    if (error?.authExpired) {
      await markTokenExpired(env, error.expiryMarker);
      throw new Error(`小米凭证已过期，请重新扫码登录：${error.message}`);
    }
    throw error;
  }
}

export async function callTool(
  name,
  args,
  env,
  fetchImpl = fetch,
) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("arguments 必须是 JSON 对象");
  }

  switch (name) {
    case "health_latest":
      return withAuthTracking(env, () => getLatestHealth(env, fetchImpl));
    case "health_sleep":
      return withAuthTracking(env, () =>
        getHealthSeries(env, "sleep", parseDays(args), fetchImpl),
      );
    case "health_heart":
      return withAuthTracking(env, () =>
        getHealthSeries(env, "heart_rate", parseDays(args), fetchImpl),
      );
    case "health_steps":
      return withAuthTracking(env, () =>
        getHealthSeries(env, "steps", parseDays(args), fetchImpl),
      );
    case "health_metric": {
      if (typeof args.key !== "string" || !/^[a-z0-9_]+$/i.test(args.key)) {
        throw new Error("key 必须是字母、数字或下划线");
      }
      return withAuthTracking(env, () =>
        getHealthSeries(env, args.key, parseDays(args), fetchImpl),
      );
    }
    case "health_auth_status":
      return getAuthStatus(env);
    case "health_login_start":
      return startQrLogin(env, fetchImpl, Date.now(), loginOptions(args, "force"));
    case "health_login_poll":
      return pollQrLogin(env, fetchImpl, Date.now(), loginOptions(args, "continuous"));
    default:
      throw new Error(`未知工具：${name}`);
  }
}
