import test from "node:test";
import assert from "node:assert/strict";
import { getAuthStatus } from "../src/xiaomi.js";

function makeEnv(token) {
  return {
    MI_HEALTH_KV: {
      async get(key) {
        if (key.startsWith("mi_fitness_token:expired:")) return null;
        assert.equal(key, "mi_fitness_token");
        return token == null ? null : JSON.stringify(token);
      },
      async put() { assert.fail("Status must not write KV"); },
      async delete() { assert.fail("Status must not delete KV"); },
    },
  };
}

test("expired credential status reports field presence without exposing secrets", async () => {
  const token = {
    pass_token: "fake-pass-secret", device_id: "fake-device-secret",
    user_id: "12345", c_user_id: "fake-cuser-secret",
    service_token: "fake-service-secret", ssecurity: "fake-security-secret",
    auth_state: "expired",
  };
  const result = await getAuthStatus(makeEnv(token));
  assert.equal(result.status, "expired");
  assert.deepEqual(result.credential_fields, {
    pass_token: true, device_id: true, user_id: true, c_user_id: true,
  });
  for (const key of ["pass_token", "device_id", "c_user_id", "service_token", "ssecurity"]) {
    assert.ok(!JSON.stringify(result).includes(token[key]));
  }
});

test("missing credentials are all false", async () => {
  const result = await getAuthStatus(makeEnv(null));
  assert.equal(result.token_present, false);
  assert.deepEqual(result.credential_fields, {
    pass_token: false, device_id: false, user_id: false, c_user_id: false,
  });
});

test("blank or missing fields are false", async () => {
  const result = await getAuthStatus(makeEnv({pass_token: " ", device_id: null, user_id: 123}));
  assert.deepEqual(result.credential_fields, {
    pass_token: false, device_id: false, user_id: true, c_user_id: false,
  });
});
