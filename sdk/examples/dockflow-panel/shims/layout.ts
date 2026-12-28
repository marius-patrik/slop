import { fixture } from "../fixture.ts";
export function openFileInEditor(path: string): void { fixture.opened.push(path); }
