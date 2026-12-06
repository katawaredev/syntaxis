import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [target, stage] = process.argv.slice(2);
const name = process.env.SYNTAXIS_PROJECT_NAME;
const readRegistry = (file) => JSON.parse(readFileSync(join(stage, file), "utf8"));
const button = readRegistry("button.json").files.find(
  ({ path }) => path === "registry/radix-nova/ui/button.tsx",
);
const colors = readRegistry("colors.json").cssVarsV4;
if (typeof button?.content !== "string" || !colors?.light || !colors?.dark) {
  throw new Error("The shadcn registry returned an incomplete Button or theme.");
}

const write = (path, contents) => writeFileSync(join(target, path), contents);
const writeJson = (path, contents) => write(path, JSON.stringify(contents, null, 2) + "\n");
mkdirSync(join(target, "src/components/ui"), { recursive: true });
mkdirSync(join(target, "src/lib"));
write("src/components/ui/button.tsx", button.content);
write("src/lib/utils.ts", 'export { cn } from "cn";\n');

writeJson("components.json", {
  $schema: "https://ui.shadcn.com/schema.json",
  style: "radix-nova",
  rsc: false,
  tsx: true,
  tailwind: {
    config: "",
    css: "src/index.css",
    baseColor: "neutral",
    cssVariables: true,
    prefix: "",
  },
  iconLibrary: "lucide",
  aliases: {
    components: "@/components",
    utils: "@/lib/utils",
    ui: "@/components/ui",
    lib: "@/lib",
    hooks: "@/hooks",
  },
});

writeJson("package.json", {
  name,
  private: true,
  version: "0.1.0",
  type: "module",
  scripts: { dev: "vite", build: "tsc --noEmit && vite build", preview: "vite preview" },
  dependencies: {
    "class-variance-authority": "^0.7.1",
    cn: "^0.5.2",
    "lucide-react": "^1.87.0",
    "radix-ui": "^1.8.1",
    react: "^19.3.1",
    "react-dom": "^19.3.1",
  },
  devDependencies: {
    "@tailwindcss/vite": "^4.2.2",
    "@types/node": "^24",
    "@types/react": "^19",
    "@types/react-dom": "^19",
    "@vitejs/plugin-react": "^6",
    shadcn: "^4.23.1",
    tailwindcss: "^4.2.2",
    "tw-animate-css": "^1.4.0",
    typescript: "~6.0.2",
    vite: "^8",
  },
});

writeJson("tsconfig.json", {
  compilerOptions: {
    target: "ES2023",
    module: "ESNext",
    moduleResolution: "Bundler",
    jsx: "react-jsx",
    types: ["node", "vite/client"],
    paths: { "@/*": ["./src/*"] },
    strict: true,
    skipLibCheck: true,
  },
  include: ["src", "vite.config.ts"],
});

write(
  "vite.config.ts",
  `import { resolve } from "node:path";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwind()],
  resolve: { alias: { "@": resolve(import.meta.dirname, "src") } },
});
`,
);

const declarations = (tokens) =>
  Object.entries(tokens)
    .map(([key, value]) => `  --${key}: ${value};`)
    .join("\n");
const theme = Object.keys(colors.light)
  .filter((key) => key !== "radius")
  .map((key) => `  --color-${key}: var(--${key});`)
  .join("\n");
write(
  "src/index.css",
  `@import "tailwindcss";
@import "tw-animate-css";
@import "shadcn/tailwind.css";

@custom-variant dark (&:is(.dark *));

@theme inline {
${theme}
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
}

:root {
${declarations(colors.light)}
}

.dark {
${declarations(colors.dark)}
}

@layer base {
  * { @apply border-border outline-ring/50; }
  body { @apply bg-background text-foreground; }
}
`,
);

write(
  "index.html",
  `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${name}</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,
);

write(
  "src/main.tsx",
  `import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@/components/ui/button";
import "./index.css";

function App() {
  const [count, setCount] = useState(0);
  return (
    <main className="mx-auto max-w-xl space-y-4 p-6">
      <h1 className="text-2xl font-semibold">shadcn/ui</h1>
      <Button type="button" onClick={() => setCount(count + 1)}>Increment</Button>
      <output className="block">Count: {count}</output>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`,
);
write(".gitignore", "node_modules\ndist\n");
