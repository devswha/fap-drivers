import { host } from "../../../../sdk.ts";

// `cli.ts link serve`: the far end of the pipe route, which another machine starts over ssh or a
// command configured for it and speaks to on stdin and stdout until the pipe ends. A person never
// runs it by hand, so it is not listed; a skill without it answers the usage and exit code 2,
// which is how a caller tells an older skill (link/select.ts).
export const usage = "";

export const run = async (args: readonly string[]): Promise<boolean> => {
  if (args.length !== 1 || args[0] !== "serve") return false;
  await host.serve_link();
  return true;
};
