// Example: the TypeScript side of examples/add.py (same functions, other preset).
//   bun src/cli.ts translate --to python examples/add.ts --report
//   bun src/cli.ts translate --from ts --to python - < examples/add.ts

export function add(a: number, b: number): number {
  return a + b;
}

export function clamp(value: number, lo: number, hi: number): number {
  if (value < lo) {
    return lo;
  } else if (value > hi) {
    return hi;
  }
  return value;
}

export function sumTo(n: number): number {
  let total = 0;
  for (let i = 1; i <= n; i++) {
    total += i;
  }
  return total;
}

console.log(add(2, 3));
