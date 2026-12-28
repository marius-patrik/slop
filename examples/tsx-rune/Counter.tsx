
import { useState } from "react";
export function formatLabel(n: number): string { return n === 1 ? "1 item" : n + " items"; }
interface CounterProps { title: string; initial?: number; }
export function Counter({ title, initial = 0 }: CounterProps) {
  const [count, setCount] = useState(initial);
  const [name, setName] = useState("");
  const doubled = count * 2;
  return (
    <div className="flex flex-col gap-4 p-4 bg-white rounded-lg shadow-md">
      <h1 className="text-xl font-bold text-gray-900">{title}</h1>
      <p className="text-sm text-gray-500">{formatLabel(count)} (doubled: {doubled})</p>
      <input className="border border-gray-300 rounded px-3 py-2" value={name} placeholder="Name"
        onChange={(e) => setName(e.target.value)} />
      <button className="bg-blue-600 text-white px-4 py-2 rounded hover:bg-blue-700"
        onClick={() => setCount(count + 1)}>Increment</button>
      {count > 0 && <button onClick={() => setCount(0)}>Reset</button>}
    </div>
  );
}
