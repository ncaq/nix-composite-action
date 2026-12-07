// composite actionの`action.yml`が参照するステップの出力が、実際にあることを確かめます。
//
// 無い出力を参照しても式は空文字になるだけで、ワークフローは失敗しません。
// 例えば`if: steps.niks3-token.outputs.daemon-trusted != 'false'`の名前を打ち間違えると、
// 条件が常に真になって、信頼されないランナーでもniks3-actionを呼び続けます。
// `action.yml`はワークフローではないので、actionlintの検査も掛かりません。
//
// YAMLのパーサを依存に持っていないので、このリポジトリの`action.yml`の書き方に合わせて行の形で読みます。
// 読めない形のステップに出会った時は、検査を通さずに失敗させます。

import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { describe, expect, test } from "vitest";

/** リポジトリのルートです。 */
const root = path.join(import.meta.dirname, "..");

/** ステップ1つから、出力の検査に要るものを読んだ結果です。 */
interface Step {
  id: string | undefined;
  /** 出力の名前の一覧です。他のリポジトリのアクションは一覧が手元に無いので`undefined`です。 */
  outputs: readonly string[] | undefined;
}

/** `steps.<id>.outputs.<名前>`の形の参照です。 */
interface Reference {
  step: string;
  output: string;
}

/** ステップのキーは、先頭の`- `の直後か、それと同じ字下げにあります。 */
const idPattern = /^(?: {4}- | {6})id: (\S+)/m;
const usesPattern = /^(?: {4}- | {6})uses: (\S+)/m;
const runPattern = /^(?: {4}- | {6})run: /m;

/** このリポジトリのアクションを呼ぶ`uses`の接頭辞です。 */
const localPrefix = "$/" as const;

/** `action.yml`を、ステップごとの文字列に分けます。 */
function splitSteps(text: string): readonly string[] {
  const steps = text.split(/^ {2}steps:\n/m).at(1);
  if (steps == null) {
    throw new Error("action.yml has no steps");
  }
  // 最初のステップより前にあるコメントだけの塊は、ステップではないので除きます。
  return steps.split(/^(?= {4}- )/m).filter((block) => block.startsWith("    - "));
}

/** このリポジトリのアクションが`action.yml`で宣言している出力の名前を読みます。 */
async function localOutputs(dir: string): Promise<readonly string[]> {
  const text = await readFile(path.join(root, dir, "action.yml"), "utf8");
  const section = /^outputs:\n((?: .*\n|\n)*)/m.exec(text)?.at(1) ?? "";
  return Array.from(section.matchAll(/^ {2}([\w-]+):\s*$/gm), (match) => match.at(1) ?? "");
}

/** `run`のスクリプトが`GITHUB_OUTPUT`へ書いている出力の名前を読みます。 */
function scriptOutputs(block: string): readonly string[] {
  return Array.from(
    block.matchAll(/echo "([\w-]+)=.*" >> "\$GITHUB_OUTPUT"/g),
    (match) => match.at(1) ?? "",
  );
}

async function readStep(block: string): Promise<Step> {
  const id = idPattern.exec(block)?.at(1);
  const uses = usesPattern.exec(block)?.at(1);
  if (uses != null) {
    return {
      id,
      outputs: uses.startsWith(localPrefix)
        ? await localOutputs(uses.slice(localPrefix.length))
        : undefined,
    };
  }
  if (runPattern.test(block)) {
    return { id, outputs: scriptOutputs(block) };
  }
  throw new Error(`a step has neither uses nor run:\n${block}`);
}

/** `action.yml`の中の、ステップの出力への参照を全て拾います。 */
function findReferences(text: string): readonly Reference[] {
  return Array.from(text.matchAll(/steps\.([\w-]+)\.outputs\.([\w-]+)/g), (match) => ({
    step: match.at(1) ?? "",
    output: match.at(2) ?? "",
  }));
}

/** 参照のうち、ステップが無いものと、ステップに無い出力を指すものを返します。 */
async function findMissingReferences(text: string): Promise<readonly Reference[]> {
  const steps = await Promise.all(splitSteps(text).map(readStep));
  return findReferences(text).filter(({ step, output }) => {
    const found = steps.find(({ id }) => id === step);
    return found == null || (found.outputs != null && !found.outputs.includes(output));
  });
}

describe("action.yml", () => {
  test("refers only to step outputs that exist", async () => {
    const text = await readFile(path.join(root, "action.yml"), "utf8");
    // 参照を拾えていないと、何も確かめないまま通ってしまいます。
    expect(findReferences(text)).toContainEqual({
      step: "niks3-token",
      output: "daemon-trusted",
    } as const);
    expect(await findMissingReferences(text)).toEqual([]);
  });

  test("reports a reference to an output that a local action does not declare", async () => {
    const text = await readFile(path.join(root, "action.yml"), "utf8");
    const typo = text.replace("outputs.daemon-trusted", "outputs.daemon-trustd");
    expect(await findMissingReferences(typo)).toEqual([
      { step: "niks3-token", output: "daemon-trustd" },
    ] as const);
  });

  test("reports a reference to an output that a script does not write", async () => {
    const text = await readFile(path.join(root, "action.yml"), "utf8");
    const typo = text.replace("steps.niks3.outputs.bin", "steps.niks3.outputs.binary");
    expect(await findMissingReferences(typo)).toEqual([
      { step: "niks3", output: "binary" },
    ] as const);
  });

  test("reports a reference to a step that does not exist", async () => {
    const text = await readFile(path.join(root, "action.yml"), "utf8");
    const typo = text.replace("steps.niks3.outputs.bin", "steps.nix3.outputs.bin");
    expect(await findMissingReferences(typo)).toEqual([{ step: "nix3", output: "bin" }] as const);
  });
});
