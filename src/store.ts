import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

// Écriture atomique : un arrêt en pleine écriture laisse l'ancien fichier intact, jamais un JSON tronqué
export async function saveJson(file: string, data: unknown): Promise<void> {
  const text = JSON.stringify(data);
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  const handle = await open(temp, "w");
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
}

// `undefined` = fichier jamais écrit ; un fichier abîmé lève une erreur au lieu de passer pour un premier démarrage
export async function readJson(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return JSON.parse(text);
}
