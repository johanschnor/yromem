// Skjuler Node 22's "SQLite is an experimental feature"-advarsel uden et kommandolinjeflag.
// Claude Desktops indbyggede Node kører det første argument efter "node" som scriptet, så yromem må ikke startes
// med flag foran server.js. Importeres først i server.js og cli.js, før node:sqlite indlæses.
const emit = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type ?? warning?.name;
  if (type === 'ExperimentalWarning' && /sqlite/i.test(String(warning?.message ?? warning))) return;
  return emit.call(this, warning, ...rest);
};
