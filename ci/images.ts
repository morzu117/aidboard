import type { ImageDeclarable } from './declaration.js';

interface RecetteImage {
  readonly recette: string;
  readonly argument: string;
}

export const IMAGES: Readonly<Record<ImageDeclarable, RecetteImage>> = Object.freeze({
  node20: { recette: 'Containerfile.node', argument: 'NODE_VERSION=20' },
  node22: { recette: 'Containerfile.node', argument: 'NODE_VERSION=22' },
  node24: { recette: 'Containerfile.node', argument: 'NODE_VERSION=24' },
  'node22-uv-playwright': { recette: 'Containerfile.e2e', argument: 'NODE_VERSION=22' },
  'python3.10': { recette: 'Containerfile.python', argument: 'PYTHON_VERSION=3.10' },
  'python3.11': { recette: 'Containerfile.python', argument: 'PYTHON_VERSION=3.11' },
  'python3.12': { recette: 'Containerfile.python', argument: 'PYTHON_VERSION=3.12' },
  'python3.13': { recette: 'Containerfile.python', argument: 'PYTHON_VERSION=3.13' },
  'python3.14': { recette: 'Containerfile.python', argument: 'PYTHON_VERSION=3.14' },
} satisfies Record<ImageDeclarable, RecetteImage>);
