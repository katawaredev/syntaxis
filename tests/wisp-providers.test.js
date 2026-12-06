import { expect, test } from "bun:test";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";
import {
  providerAccountHosts,
  providerModelHosts,
  wispProviderHosts,
} from "../services/wisp/provider-hosts.mjs";
import "../services/wisp/relay.mjs";

const providers = builtinProviders();

test("review every pinned Pi provider when updating the browser relay", () => {
  expect(Object.keys(providerModelHosts).sort()).toEqual(providers.map(({ id }) => id).sort());
});

test("default Pi model hosts match the reviewed browser relay coverage", () => {
  const differences = [];
  for (const provider of providers) {
    const reviewed = providerModelHosts[provider.id];
    if (reviewed == null) continue;
    const models = provider.getAllModels?.() ?? provider.getModels();
    const urls = models.map(({ baseUrl }) => new URL(baseUrl));
    const hosts = [
      ...new Set(
        urls.map(({ protocol, host }) => (protocol === "https:" ? host : protocol + "//" + host)),
      ),
    ].sort();
    if (JSON.stringify(hosts) !== JSON.stringify([...reviewed].sort())) {
      differences.push({ provider: provider.id, pinned: hosts, reviewed });
    }
  }
  expect(differences).toEqual([]);
});

test("review account endpoints for each Pi OAuth provider covered by the relay", () => {
  const oauthProviders = providers
    .filter(({ id, auth }) => providerModelHosts[id] && auth.oauth)
    .map(({ id }) => id);
  expect(oauthProviders.filter((id) => !providerAccountHosts[id]?.length)).toEqual([]);
  expect(Object.keys(providerAccountHosts).filter((id) => !providerModelHosts[id]?.length)).toEqual(
    [],
  );
});

test("the relay admits the reviewed HTTPS hosts and matches their exact hostnames", () => {
  const allowed = (host) => wisp.options.hostname_whitelist.some((pattern) => pattern.test(host));
  expect(wisp.options.port_whitelist).toEqual([443]);
  for (const host of wispProviderHosts) {
    expect(host).toMatch(/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/);
    expect(allowed(host)).toBe(true);
    expect(allowed(`${host}.example.invalid`)).toBe(false);
    expect(allowed(`unlisted.${host}`)).toBe(false);
  }
  for (const host of [
    "acct.openai.azure.com",
    "bedrock-runtime.us-east-1.amazonaws.com",
    "us-central1-aiplatform.googleapis.com",
  ]) {
    expect(allowed(host)).toBe(false);
  }
});
