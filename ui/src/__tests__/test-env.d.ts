declare const __dirname: string;

declare module "node:fs" {
  export function readFileSync(filePath: string, encoding: "utf-8" | "utf8"): string;
  export function readdirSync(
    dirPath: string,
    options: { withFileTypes: true }
  ): Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  const fsDefault: {
    readFileSync: typeof readFileSync;
    readdirSync: typeof readdirSync;
  };
  export default fsDefault;
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
  export function relative(from: string, to: string): string;
  const pathDefault: {
    resolve: typeof resolve;
    join: typeof join;
    relative: typeof relative;
  };
  export default pathDefault;
}
