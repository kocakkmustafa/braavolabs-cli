import { lstatSync } from "node:fs";
import { realPath } from "./real-place";
import { projectText } from "./project-formats";

import { permissionReport } from "../permission-contract";

function read(root: string, file: string) {
  const text = lstatSync(root).isDirectory() && projectText(realPath(root), [], file);
  if (!text) throw new Error("Invalid permission manifest");
  return text;
}

export function previewBundle(root: string, reviewDir?: string) {
  return permissionReport(read(root, "manifest.json"), reviewDir === undefined ? undefined : read(reviewDir, "review.json"));
}

// EK3-02: one read of the manifest feeds both the local report and the shared-policy request.
export function previewBundleWithText(root: string, reviewDir?: string) {
  const text = read(root, "manifest.json");
  return { text, report: permissionReport(text, reviewDir === undefined ? undefined : read(reviewDir, "review.json")) };
}
