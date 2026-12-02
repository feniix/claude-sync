/** Terminal output: colors only on a TTY without NO_COLOR, plain tables. */

import { styleText } from "node:util";
import Table from "cli-table3";

type Format = Parameters<typeof styleText>[0];

function colorOn(stream: NodeJS.WriteStream): boolean {
  return Boolean(stream.isTTY) && !process.env.NO_COLOR;
}

export function c(format: Format, text: string, stream: NodeJS.WriteStream = process.stdout): string {
  return colorOn(stream) ? styleText(format, text, { validateStream: false }) : text;
}

export const out = (msg = "") => process.stdout.write(`${msg}\n`);
export const err = (msg = "") => process.stderr.write(`${msg}\n`);

export const ok = (msg: string) => out(`${c("green", "✓")} ${msg}`);
export const warn = (msg: string) => out(`${c("yellow", "⚠")} ${msg}`);
export const fail = (msg: string) => out(`${c("red", "✗")} ${msg}`);
export const dim = (msg: string) => c("dim", msg);
export const log = (msg: string) => out(`${dim("•")} ${msg}`);

export function table(head: string[], rows: string[][], opts: { title?: string; align?: Array<"left" | "right"> } = {}): string {
  const t = new Table({
    head,
    ...(opts.align ? { colAligns: opts.align } : {}), // cli-table3 can't take undefined here
    style: { head: colorOn(process.stdout) ? ["bold"] : [], border: colorOn(process.stdout) ? ["grey"] : [] },
    wordWrap: true,
  });
  t.push(...rows);
  return (opts.title ? `${c("bold", opts.title)}\n` : "") + t.toString();
}
