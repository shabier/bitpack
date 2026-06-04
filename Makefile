.PHONY: all test typecheck build serve bench clean

all: typecheck test

test:
	bunx vitest run

typecheck:
	bunx tsc --noEmit

build: dev/demo/bitpack.js

dev/demo/bitpack.js: bitpack.ts
	bun build ./bitpack.ts --outfile dev/demo/bitpack.js --format esm --target browser

serve: build
	node dev/serve.mjs

bench: build
	node bench.mjs

clean:
	rm -f dev/demo/bitpack.js
