import { lstatSync, realpathSync } from "node:fs";
import { projectText } from "./project-formats";

import { permissionReport } from "../permission-contract";

function read(root: string, file: string) {
  const text = lstatSync(root).isDirectory() && projectText(realpathSync(root), [], file);
  if (!text) throw new Error("Invalid permission manifest");
  return text;
}

export function previewBundle(root: string, reviewDir?: string) {
  return permissionReport(read(root, "manifest.json"), reviewDir === undefined ? undefined : read(reviewDir, "review.json"));
}
