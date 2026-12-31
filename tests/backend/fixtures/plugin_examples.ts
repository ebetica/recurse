import { part, type Api, type PluginWeb } from "recurse/plugin";

void function page({ provide, api }: PluginWeb) {
  const names = provide(part<() => string[]>("example.names"), () => []);
  const read: Api = api;
  return { names, read };
};
