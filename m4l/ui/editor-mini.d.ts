// The pinned @strudel/mini package ships its grammar as an untyped Peggy module.
declare module '@strudel/mini/krill-parser.js' {
  export function parse(source: string): unknown;
}
