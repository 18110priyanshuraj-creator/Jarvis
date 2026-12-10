import { mkdir, writeFile } from "node:fs/promises";
import { renderStudyCard } from "../services/study-card-renderer.js";

const preview = renderStudyCard({
  title: "NEWTON'S SECOND LAW",
  subject: "JEE MAIN PHYSICS",
  topic: "Force, mass and acceleration",
  kind: "formula_sheet",
  sections: [
    { heading: "CORE FORMULA", lines: ["F = m x a", "SI unit: newton (N) = kg m/s^2"] },
    { heading: "DIMENSIONAL FORMULA", lines: ["[F] = [M L T^-2]", "1 N = 1 kg m s^-2"] },
    { heading: "SOLVED EXAMPLE", lines: ["m = 2 kg, a = 3 m/s^2", "F = 2 x 3 = 6 N"] },
    { heading: "EXAM CHECKS", lines: ["Use SI units before substitution.", "Force direction follows acceleration."] }
  ],
  footer: "JEE MAIN | FORMULA REVIEW | PRIVATE TEST ASSET"
});

await mkdir("artifacts", { recursive: true });
await writeFile("artifacts/business-os-study-card-preview.png", preview);
process.stdout.write("Rendered deterministic PNG preview: 1600x2000\n");
