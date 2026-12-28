import { fixture } from "../fixture.ts";
export function requestLineReveal(path: string, line: number): void { fixture.revealed.push({ path, line }); }
