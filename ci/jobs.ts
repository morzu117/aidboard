export const CODE_PANNE_HOTE = 86;

interface Job {
  readonly cle: string;
  readonly nomCheck: string;
  readonly image: 'node22' | 'node24' | 'labo';
  readonly palier: 'base' | 'proc';
  readonly tun: boolean;
  readonly uidInterne: 0 | 1000;
  readonly delaiMinutes: number;
  readonly etapes: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export const JOBS = [
  {
    cle: 'contrat-cli',
    nomCheck: 'contrat-cli',
    image: 'node22',
    palier: 'base',
    tun: false,
    uidInterne: 1000,
    delaiMinutes: 15,
    etapes: [
      'npm ci',
      'mkdir -p "$RUNNER_TEMP"',
      'npm install --global --prefix "$RUNNER_TEMP" @openai/codex@0.172.0',
      'python3 -m venv "$RUNNER_TEMP/uv"',
      '"$RUNNER_TEMP/uv/bin/pip" install uv==0.12.19',
      'UV_TOOL_BIN_DIR="$RUNNER_TEMP/bin" "$RUNNER_TEMP/uv/bin/uv" tool install --python 3.14 mistral-vibe==3.1.5',
      'export PATH="$RUNNER_TEMP/bin:$PATH"',
      'npx vitest run test/avis-contrat-cli.test.ts',
    ],
    env: { AID_CONTRAT_CLI: '1' },
  },
  {
    cle: 'isolation',
    nomCheck: 'isolation',
    image: 'node22',
    palier: 'proc',
    tun: false,
    uidInterne: 1000,
    delaiMinutes: 15,
    etapes: ['npm ci', 'bwrap --version', 'npx vitest run test/isolation'],
    env: { AID_BWRAP_REQUIS: '1' },
  },
  {
    cle: 'gate-22',
    nomCheck: 'gate (node 22)',
    image: 'node22',
    palier: 'proc',
    tun: false,
    uidInterne: 1000,
    delaiMinutes: 30,
    etapes: ['npm ci', 'npm run gate'],
    env: {},
  },
  {
    cle: 'gate-24',
    nomCheck: 'gate (node 24)',
    image: 'node24',
    palier: 'proc',
    tun: false,
    uidInterne: 1000,
    delaiMinutes: 30,
    etapes: ['npm ci', 'npm run gate'],
    env: {},
  },
  {
    cle: 'labo',
    nomCheck: 'labo serveur',
    image: 'labo',
    palier: 'proc',
    tun: true,
    uidInterne: 0,
    delaiMinutes: 20,
    etapes: ['npm ci', 'npm run gate:labo'],
    env: {},
  },
  {
    cle: 'e2e',
    nomCheck: 'e2e',
    image: 'node22',
    palier: 'proc',
    tun: false,
    uidInterne: 1000,
    delaiMinutes: 45,
    etapes: ['npm ci', 'npx playwright install chromium', 'npm run gate:e2e'],
    env: {},
  },
] as const satisfies readonly Job[];

export type CleJob = (typeof JOBS)[number]['cle'];
