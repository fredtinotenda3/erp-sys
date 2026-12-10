// The shape a service result has after load() / the HTTP API JSON-roundtrips it: Dates and Decimals become
// strings, undefined object keys disappear. Lets pages type what they actually receive.
type Primitive = string | number | boolean | null | undefined;
export type Jsonify<T> =
  T extends Date ? string
  : T extends { toFixed: (n: number) => string; toNumber: () => number } ? string
  : T extends Primitive ? T
  : T extends readonly (infer U)[] ? Jsonify<U>[]
  : T extends object ? { [K in keyof T]: Jsonify<T[K]> }
  : T;
