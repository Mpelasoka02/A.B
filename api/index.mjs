export default async function handler(req, res) {
  const mod = await import('../dist/MPELA/server/server.mjs');
  return mod.reqHandler(req, res);
}
