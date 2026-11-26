/** Does one of many things, so that its failure never holds up the others. Undefined when it failed. */
export async function isolated<T>(what: string, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'failed, and skipped', what, error: String(err) }));
    return undefined;
  }
}
