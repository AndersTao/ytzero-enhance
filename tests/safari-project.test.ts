import { expect, test } from "bun:test";

test("the Safari wrapper ships the locale catalogs with the extension", async () => {
  const project = await Bun.file(new URL("../safari/YT Zero Enhance/YT Zero Enhance.xcodeproj/project.pbxproj", import.meta.url)).text();
  // Without them Safari reports a missing default_locale, name and description.
  expect(project).toContain("path = Resources/_locales;");
  expect(project.match(/_locales in Resources \*\/,/g)?.length).toBe(2);
});
