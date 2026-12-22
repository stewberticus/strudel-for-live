// Imported first by the entry point. Strudel prints banners with console.log, and on an
// MCP stdio server stdout carries the protocol, so all logging goes to stderr.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);
console.debug = (...args: unknown[]) => console.error(...args);
export {};
