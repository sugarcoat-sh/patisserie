/**
 * The picker's path input, split the way a shell completes it: the folder to list, and the start
 * of a name inside it to filter by. "/code/ag" → list "/code", filter "ag"; "/code/" → list "/code".
 */
export function splitPath(input: string): { parent: string; filter: string } {
  const slash = input.lastIndexOf('/');
  if (slash === -1) return { parent: input === '~' ? '~' : '', filter: input === '~' ? '' : input };
  return { parent: input.slice(0, slash) || '/', filter: input.slice(slash + 1) };
}

/** `folder` joined with a child's name, ending in a slash so the next listing is that child's */
export function into(folder: string, name: string): string {
  return `${folder.replace(/\/+$/, '')}/${name}/`;
}

/** As the input shows a folder: with a trailing slash, so typing goes on inside it */
export function asInput(folder: string): string {
  return folder.endsWith('/') ? folder : `${folder}/`;
}

/** The folder `folder` is in ("/" for "/" itself) */
export function parentOf(folder: string): string {
  const trimmed = folder.replace(/\/+$/, '');
  const slash = trimmed.lastIndexOf('/');
  return slash <= 0 ? '/' : trimmed.slice(0, slash);
}
