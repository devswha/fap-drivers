/** The word after the flag `name` in a command line, or undefined when the flag is not there. */
export const option = (args: readonly string[], name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
