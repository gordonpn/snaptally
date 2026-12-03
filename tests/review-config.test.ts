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
    assert.match(
      source,
      / {4}env:\n {6}USE_REVIEW_GATEWAY: \$\{\{ secrets\.REVIEW_GATEWAY_TOKEN != '' \}\}\n {4}steps:/u,
    );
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
    assert.equal(
      spawnSync("sh", ["-c", command], {
        env: {
          ...directFallbackConfiguration(),
          ...gatewayConfiguration(),
          DEEPSEEK_API_BASE: "http://invalid",
        },
      }).status,
      0,
    );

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

test("reviewer routing keeps models, endpoints and credentials on the selected path", () => {
  const deepseek = readFileSync(
    new URL("../.github/workflows/deepseek-review.yml", import.meta.url),
    "utf8",
  );
  for (const input of [
    `chat-token: \${{ env.USE_REVIEW_GATEWAY == 'true' && secrets.REVIEW_GATEWAY_TOKEN || secrets.DEEPSEEK_API_KEY }}`,
    `base-url: \${{ env.USE_REVIEW_GATEWAY == 'true' && 'https://shunt-shim.gordon-pn.com/v1' || vars.DEEPSEEK_API_BASE }}`,
    `model: \${{ env.USE_REVIEW_GATEWAY == 'true' && 'fast' || 'deepseek-v4-flash' }}`,
  ]) {
    assert.ok(deepseek.includes(input), input);
  }

  const prAgent = readFileSync(
    new URL("../.github/workflows/pr-agent.yml", import.meta.url),
    "utf8",
  );
  const gateway = prAgent
    .split("- name: PR Agent Action (Gateway)")[1]
    ?.split("- name: PR Agent Action (Direct DeepSeek fallback)")[0];
  const direct = prAgent.split("- name: PR Agent Action (Direct DeepSeek fallback)")[1];
  assert.ok(gateway);
  assert.ok(direct);
  for (const input of [
    "if: env.USE_REVIEW_GATEWAY == 'true'",
    'CONFIG__MODEL: "openai/fast"',
    'CONFIG__FALLBACK_MODELS: "[]"',
    `OPENAI__KEY: \${{ secrets.REVIEW_GATEWAY_TOKEN }}`,
    'OPENAI__API_BASE: "https://shunt-shim.gordon-pn.com/v1"',
    'DEEPSEEK_API_KEY: ""',
    'OPENAI_KEY: ""',
  ]) {
    assert.ok(gateway.includes(input), input);
  }
  assert.ok(!gateway.includes("secrets.DEEPSEEK_API_KEY"));
  for (const input of [
    "if: env.USE_REVIEW_GATEWAY != 'true'",
    'CONFIG.MODEL: "deepseek/deepseek-chat"',
    `DEEPSEEK_API_KEY: \${{ secrets.DEEPSEEK_API_KEY }}`,
    `OPENAI_KEY: \${{ secrets.DEEPSEEK_API_KEY }}`,
    `DEEPSEEK_API_BASE: \${{ vars.DEEPSEEK_API_BASE }}`,
  ]) {
    assert.ok(direct.includes(input), input);
  }
  assert.ok(!direct.includes("secrets.REVIEW_GATEWAY_TOKEN"));
  assert.ok(!direct.includes("OPENAI__API_BASE"));
});
