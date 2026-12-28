import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "playwright/test";
import type { ImageAssetMetadata } from "@story-to-cyoa/domain";
import { fixtureImage, imageMetadata } from "./helpers/image-assets.js";

const image = { name: "harbor.png", mimeType: "image/png", buffer: fixtureImage() };

async function upload(request: APIRequestContext, base: string, metadata: ImageAssetMetadata) {
  const response = await request.post(`${base}/candidates`, {
    multipart: { file: image, metadata: JSON.stringify({ operationId: randomUUID(), approved: true, metadata }) },
  });
  await expect(response).toBeOK();
  return await response.json() as { assetId: string; versionId: string };
}

async function approve(request: APIRequestContext, base: string, metadata: ImageAssetMetadata) {
  const { assetId, versionId } = await upload(request, base, metadata);
  const review = await request.get(`${base}/${assetId}/review`, { params: { versionId } });
  await expect(review).toBeOK();
  await expect(await request.post(`${base}/${assetId}/approve`, {
    data: { versionId, fingerprint: (await review.json()).fingerprint, operationId: randomUUID(), approved: true },
  })).toBeOK();
}

const artworkTest = test.extend<{ artwork: { assetUrl: string } }>({
  artwork: async ({ request, page }, use) => {
    const response = await request.post("/api/long-form/projects", { data: { name: "Artwork filter review" } });
    await expect(response).toBeOK();
    const projectId = (await response.json()).project.id as string;
    await page.addInitScript(id => {
      localStorage.setItem("story-to-cyoa.long-form-project-id", id);
      localStorage.setItem("story-to-cyoa.long-form-stage", "assets");
    }, projectId);
    try {
      await use({ assetUrl: `/api/long-form/projects/${projectId}/assets` });
    } finally {
      await expect(await request.post(`/api/projects/${projectId}/archive`)).toBeOK();
    }
  },
});

for (const creating of [true, false]) {
  artworkTest(`binding search Enter does not ${creating ? "create" : "revise"} a candidate, and the save button works with Enter`, async ({ page, request, artwork }) => {
    const { assetUrl } = artwork;
    const original = creating ? undefined : await upload(request, assetUrl, imageMetadata);
    await page.goto("/#long-form");
    const inspector = page.getByRole("region", { name: "Asset inspector" });
    if (creating) {
      await page.getByRole("button", { name: "New asset", exact: true }).click();
      await inspector.getByLabel("Image file", { exact: true }).setInputFiles(image);
      await inspector.getByLabel("Description", { exact: true }).fill(imageMetadata.description);
      await inspector.getByLabel("Alternative text", { exact: true }).fill(imageMetadata.altText);
    } else {
      await page.getByRole("button", { name: /Harbor study.*candidate/ }).click();
    }
    await inspector.getByLabel("Title", { exact: true }).fill("Reviewed harbor study");
    await inspector.getByRole("combobox", { name: "Asset role", exact: true }).selectOption("reference-sheet");
    const save = inspector.getByRole("button", { name: creating ? "Upload candidate" : "Save metadata candidate", exact: true });
    await expect(save).toBeEnabled();
    // Count browser submit events synchronously, including an implicit submit while a request is still in flight.
    await inspector.locator("form").evaluate(form => {
      document.documentElement.dataset.candidateSubmits = "0";
      form.addEventListener("submit", () => {
        const data = document.documentElement.dataset;
        data.candidateSubmits = String(Number(data.candidateSubmits) + 1);
      });
    });

    const bindingSearches = creating ? ["canonical character", "world location"] : ["world location", "canonical character"];
    for (const label of bindingSearches) {
      const search = inspector.getByRole("searchbox", { name: `Search ${label}`, exact: true });
      await search.fill("harbor");
      await search.press("Enter");
      const count = await page.locator("html").getAttribute("data-candidate-submits");
      if (count !== "0") {
        // Preserve evidence of the actual write when run against the reviewed version.
        await expect(page.getByRole("status", { name: "Asset activity" })).toHaveText(/Candidate saved/);
      }
      expect(count, `Enter in the ${label} search dispatched a candidate form submission`).toBe("0");
      await expect(search).toBeFocused();
      await search.press("Tab");
      await expect(inspector.getByRole("combobox", { name: label === "world location" ? "World location" : "Canonical character", exact: true })).toBeFocused();
    }
    if (original) {
      const before = await request.get(`${assetUrl}/${original.assetId}`);
      await expect(before).toBeOK();
      expect((await before.json()).totalVersions).toBe(1);
    } else {
      expect((await (await request.get(assetUrl)).json()).total).toBe(0);
    }
    await save.focus();
    await save.press("Enter");
    await expect(page.getByRole("status", { name: "Asset activity" })).toHaveText(/Candidate saved/);
    await expect(page.locator("html")).toHaveAttribute("data-candidate-submits", "1");
    await expect(inspector.getByRole("heading", { name: "Reviewed harbor study", exact: true })).toBeVisible();
    const list = await (await request.get(assetUrl)).json();
    expect(list.total).toBe(1);
    const saved = await (await request.get(`${assetUrl}/${list.items[0].assetId}`)).json();
    expect(saved.totalVersions).toBe(creating ? 1 : 2);
    expect(saved.selected.content.status).toBe("candidate");
  });
}

for (const inLibrary of [true, false]) {
  artworkTest(`${inLibrary ? "Asset Library" : "ArtworkPicker"} restores variant fields, pauses invalid queries, and clears binding filters`, async ({ page, request, artwork }) => {
    const { assetUrl } = artwork;
    await approve(request, assetUrl, { ...imageMetadata, title: "Quiet portrait", designation: { role: "portrait", expressionKey: "quiet" } });
    await approve(request, assetUrl, { ...imageMetadata, title: "Harbor at night", designation: { role: "map", stateKey: "night" } });
    await upload(request, assetUrl, { ...imageMetadata, title: "Unapproved study" });
    // Supply lookup options to exercise both binding fields without authoring a story or a world.
    await page.route(url => url.pathname === `${assetUrl}/bindings`, async route => {
      const kind = new URL(route.request().url()).searchParams.get("kind");
      const item = kind === "character" ? { id: "character-fixture", name: "Fixture character" } : { id: "location-fixture", name: "Fixture location" };
      await route.fulfill({ json: { total: 1, items: [item] } });
    });
    await page.goto("/#long-form");
    if (inLibrary) await page.getByLabel("Approved versions only", { exact: true }).check();
    else {
      await page.getByRole("button", { name: "Locations and time", exact: true }).click();
      const world = page.getByRole("region", { name: "World authoring", exact: true });
      await world.getByLabel("World enabled", { exact: true }).check();
      await world.getByRole("button", { name: "Add location", exact: true }).click();
      await world.getByRole("button", { name: "Map artwork 1", exact: true }).click();
    }
    const surface = inLibrary ? page.getByRole("region", { name: "Asset catalogue", exact: true }) : page.getByRole("group", { name: "Map artwork 1", exact: true });
    const portrait = surface.getByRole("button", { name: /Quiet portrait/ });
    const map = surface.getByRole("button", { name: /Harbor at night/ });
    const toggle = surface.getByRole("button", { name: inLibrary ? "Binding filters" : "Artwork filters", exact: true });
    await expect(portrait).toBeVisible();
    await expect(map).toBeVisible();
    await toggle.click();
    const expression = surface.getByLabel(inLibrary ? "Filter by expression key" : "Expression key", { exact: true });
    const state = surface.getByLabel(inLibrary ? "Filter by state key" : "State key", { exact: true });
    await expression.fill("quiet");
    await expect(map).toBeHidden();
    await expect(portrait).toBeVisible();
    await toggle.click();
    await toggle.click();
    await expect.soft(expression).toHaveValue("quiet", { timeout: 1000 });
    await expect(map).toBeHidden();
    await expression.fill("quiet");
    await expression.fill("");
    await state.fill("night");
    await expect(portrait).toBeHidden();
    await expect(map).toBeVisible();
    await toggle.click();
    await toggle.click();
    await expect.soft(state).toHaveValue("night", { timeout: 1000 });
    await expect(portrait).toBeHidden();
    const queryUrls: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname === assetUrl) queryUrls.push(request.url());
    });
    for (const [field, label, correction] of [[expression, "Expression key", "quiet"], [state, "State key", "night"]] as const) {
      const beforeInvalid = queryUrls.length;
      const guidance = surface.getByRole("alert").filter({ hasText: label });
      await field.fill("not valid");
      await expect(field).toHaveAttribute("aria-invalid", "true");
      await expect(guidance).toBeVisible();
      await expect(portrait).toBeHidden();
      await expect(map).toBeHidden();
      await toggle.click();
      await expect(guidance).toBeVisible();
      await toggle.click();
      await expect(field).toHaveValue("not valid");
      expect(queryUrls).toHaveLength(beforeInvalid);
      await field.fill(correction);
      await expect(guidance).toBeHidden();
      await expect(surface.getByText("No assets found.", { exact: true })).toBeVisible();
    }
    const character = surface.getByRole("combobox", { name: inLibrary ? "Filter by character" : "Artwork character", exact: true });
    const location = surface.getByRole("combobox", { name: inLibrary ? "Filter by location" : "Artwork location", exact: true });
    await character.selectOption("character-fixture");
    const allBindings = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === assetUrl && url.searchParams.get("characterId") === "character-fixture"
        && url.searchParams.get("locationId") === "location-fixture"
        && url.searchParams.get("expressionKey") === "quiet" && url.searchParams.get("stateKey") === "night";
    });
    await location.selectOption("location-fixture");
    expect((await allBindings).ok()).toBe(true);
    await expect(surface.getByText("No assets found.", { exact: true })).toBeVisible();
    const cleared = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === assetUrl && url.searchParams.get("approvedOnly") === "true"
        && ["characterId", "locationId", "expressionKey", "stateKey"].every(key => !url.searchParams.has(key));
    });
    await surface.getByRole("button", { name: "Clear binding filters", exact: true }).click();
    expect((await cleared).ok()).toBe(true);
    for (const field of [expression, state, character, location]) await expect(field).toHaveValue("");
    await expect(portrait).toBeVisible();
    await expect(map).toBeVisible();
    await expect(surface.getByRole("button", { name: /Unapproved study/ })).toBeHidden();
  });
}
