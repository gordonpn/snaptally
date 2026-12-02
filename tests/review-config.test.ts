import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function directFallbackConfiguration(): Record<string, string> {
  return {
    DEEPSEEK_API_KEY: "test-provider",
    GITHUB_TOKEN: "test-github",
    DEEPSEEK_API_BASE: "https://api.deepseek.com",
  };
}

function gatewayConfiguration(): Record<string, string> {
  return {
    REVIEW_GATEWAY_TOKEN: "test-gateway-token",
    GITHUB_TOKEN: "test-github",
  };
}

for (const workflow of ["pr-agent", "deepseek-review"]) {
  test(`${workflow} validates gateway and direct fallback configuration`, () => {
    const source = readFileSync(
      new URL(`../.github/workflows/${workflow}.yml`, import.meta.url),
      "utf8",
    );
    assert.match(source, /REVIEW_GATEWAY_TOKEN != ''/);
    assert.match(source, /https:\/\/shunt-shim\.gordon-pn\.com\/v1/);

    const command = source.match(
      /Validate required reviewer configuration[\s\S]*?run: '(.+)'/u,
    )?.[1];
    assert.ok(command);

    for (const gatewayToken of [undefined, ""]) {
      const baseEnv = {
        ...directFallbackConfiguration(),
        ...(gatewayToken === undefined ? {} : { REVIEW_GATEWAY_TOKEN: gatewayToken }),
      };
      assert.equal(spawnSync("sh", ["-c", command], { env: baseEnv }).status, 0);

      for (const name of Object.keys(directFallbackConfiguration())) {
        for (const value of ["", undefined]) {
          const env = { ...baseEnv };
          if (value === undefined) {
            delete env[name];
          } else {
            env[name] = value;
          }
          const result = spawnSync("sh", ["-c", command], { env });
          assert.notEqual(result.status, 0);
          assert.ok(!String(result.stderr).includes("test-provider"));
        }
      }

      for (const endpoint of ["bad", "http://api.deepseek.com", "https://"]) {
        assert.notEqual(
          spawnSync("sh", ["-c", command], {
            env: { ...baseEnv, DEEPSEEK_API_BASE: endpoint },
          }).status,
          0,
        );
      }
    }

    assert.equal(spawnSync("sh", ["-c", command], { env: gatewayConfiguration() }).status, 0);

    for (const githubToken of ["", undefined]) {
      const env = { ...gatewayConfiguration() };
      if (githubToken === undefined) {
        delete env.GITHUB_TOKEN;
      } else {
        env.GITHUB_TOKEN = githubToken;
      }
      const result = spawnSync("sh", ["-c", command], { env });
      assert.notEqual(result.status, 0);
      assert.ok(!String(result.stderr).includes("test-gateway-token"));
    }
  });
}
