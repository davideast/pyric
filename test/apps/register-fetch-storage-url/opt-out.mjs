console.log(
  JSON.stringify({
    wrapped: Boolean(globalThis.fetch[Symbol.for("pyric.register.storageFetchWrapped")]),
  }),
);
process.exit(0);
