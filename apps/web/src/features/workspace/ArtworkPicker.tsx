import { useEffect, useId, useRef, useState } from "react";
import { ImageVariantKeySchema, type ImageAssetRole, type ImageCatalogueFilters, type IllustratedScene } from "@story-to-cyoa/domain";
import { assetPath, assetRequest, type AssetBinding, type AssetDetail, type AssetList, type AssetSummary, type AssetVersion } from "../../api/asset-library.js";
import "./artwork-picker.css";

export type ArtworkReference = NonNullable<IllustratedScene["background"]>;
export const artworkRoles: Record<ImageAssetRole, string> = {
  background: "Background", portrait: "Portrait", "full-scene-illustration": "Full-scene illustration", map: "Map", "reference-sheet": "Reference sheet",
};
export const artworkRoleOptions = Object.entries(artworkRoles).map(([role, name]) => <option key={role} value={role}>{name}</option>);

const isInvalidVariant = (value?: string) => Boolean(value) && !ImageVariantKeySchema.safeParse(value).success;
export const emptyArtworkBindingFilters = { characterId: undefined, locationId: undefined, expressionKey: undefined, stateKey: undefined };

export function useArtworkCatalogue(projectId: string, search: string, filters: ImageCatalogueFilters) {
  const invalidKeys = [isInvalidVariant(filters.expressionKey) && "Expression key", isInvalidVariant(filters.stateKey) && "State key"].filter(Boolean);
  const invalidFilters = invalidKeys.join(" and ");
  const query = new URLSearchParams({ search });
  for (const [key, value] of Object.entries(filters)) if (value !== undefined && value !== false) query.set(key, String(value));
  const url = `${assetPath(projectId)}?${query}`;
  const [position, setPosition] = useState<{ url: string; cursors: string[] }>({ url, cursors: [] });
  const [revision, setRevision] = useState(0);
  const cursors = position.url === url ? position.cursors : [];
  const cursor = cursors.at(-1);
  const request = `${url}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
  const [state, setState] = useState<{ request: string; revision: number; page?: AssetList; error?: string }>();
  const refresh = () => { setPosition({ url, cursors: [] }); setRevision(value => value + 1); };
  if (position.url !== url) {
    setPosition({ url, cursors: [] });
    setState(undefined);
  }
  useEffect(() => {
    if (invalidFilters) return;
    const controller = new AbortController();
    void assetRequest<AssetList>(request, { signal: controller.signal })
      .then(page => { if (!controller.signal.aborted) setState({ request, revision, page }); })
      .catch((error: Error) => { if (!controller.signal.aborted) setState({ request, revision, error: error.message }); });
    return () => controller.abort();
  }, [invalidFilters, request, revision]);
  const visible = !invalidFilters && state?.request === request && state.revision === revision ? state : undefined;
  const nextCursor = visible?.page?.nextCursor;
  return {
    page: visible?.page, error: visible?.error, invalidFilters, refresh,
    previous: cursors.length ? () => setPosition({ url, cursors: cursors.slice(0, -1) }) : undefined,
    next: nextCursor ? () => setPosition({ url, cursors: [...cursors, nextCursor] }) : undefined,
  };
}

export function ArtworkPagination({ catalogue, disabled }: { catalogue: ReturnType<typeof useArtworkCatalogue>; disabled?: boolean }) {
  const { page, previous, next } = catalogue;
  return <div className="asset-pagination">
    <button type="button" aria-label="Previous assets" disabled={disabled || !page || !previous} onClick={previous}>&larr;</button>
    {page && <span>{page.items.length ? page.offset + 1 : 0}-{page.offset + page.items.length} / {page.total}</span>}
    <button type="button" aria-label="Next assets" disabled={disabled || !next} onClick={next}>&rarr;</button>
  </div>;
}

export function ArtworkCatalogueStatus({ catalogue }: { catalogue: ReturnType<typeof useArtworkCatalogue> }) {
  if (catalogue.invalidFilters) return <p role="alert">
    {catalogue.invalidFilters} must start with an ASCII letter or digit. The remaining characters can also include hyphens and underscores.
  </p>;
  if (catalogue.error) return <p role="alert">{catalogue.error.startsWith("image_catalogue_cursor_stale")
    ? "The artwork catalogue changed. Start again from the first page." : catalogue.error} <button type="button" onClick={catalogue.refresh}>Restart asset search</button></p>;
  if (!catalogue.page) return <p role="status">Loading assets…</p>;
  if (!catalogue.page.items.length) return <p>No assets found.</p>;
  return null;
}

export function ArtworkBindingSelect({ base, kind, label, value, onChange }: { base: string; kind: "character" | "location"; label: string;
  value?: string; onChange: (id: string | undefined) => void }) {
  const [search, setSearch] = useState(""), [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<AssetBinding>();
  const query = new URLSearchParams({ kind, search, offset: String(offset) });
  const request = `${base}/bindings?${query}`;
  const [state, setState] = useState<{ request: string; items: AssetBinding[]; total: number; failed?: boolean }>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void assetRequest<{ items: AssetBinding[]; total: number }>(request, { signal: controller.signal })
      .then(page => { if (!controller.signal.aborted) setState({ request, ...page }); })
      .catch(() => { if (!controller.signal.aborted) setState({ request, items: [], total: 0, failed: true }); });
    return () => controller.abort();
  }, [request, attempt]);
  const page = state?.request === request ? state : undefined;
  const items = page?.items ?? [];
  return <div className="artwork-binding">
    <label>Search {label.toLowerCase()}<input type="search" maxLength={200} value={search}
      onChange={e => { setSearch(e.target.value); setOffset(0); }}
      onKeyDown={e => {
        if (e.key === "Enter" && e.currentTarget.form && !e.nativeEvent.isComposing) e.preventDefault();
      }} /></label>
    <label>{label}<select value={value ?? ""} onChange={e => {
      setSelected(items.find(item => item.id === e.target.value)); onChange(e.target.value || undefined);
    }}>
      <option value="">None</option>
      {value && !items.some(item => item.id === value) && <option value={value}>{selected?.id === value ? selected.name : value}</option>}
      {items.map(item => <option key={item.id} value={item.id}>{item.name} ({item.id})</option>)}
    </select></label>
    {!page && <p role="status">Loading {kind} bindings…</p>}
    {page?.failed && <p role="alert">Could not load {kind} bindings. <button type="button" onClick={() => retry(value => value + 1)}>Retry</button></p>}
    {page && page.total > 50 && <div className="asset-pagination">
      <button type="button" disabled={!offset} onClick={() => setOffset(offset - 50)}>Previous {kind} bindings</button>
      <button type="button" disabled={offset + 50 >= page.total} onClick={() => setOffset(offset + 50)}>Next {kind} bindings</button>
    </div>}
  </div>;
}

type ArtworkResolution = AssetVersion | "loading" | "unavailable";

export function artworkResolution(images: Record<string, AssetVersion | null>, image: ArtworkReference): ArtworkResolution {
  const version = images[image.versionId];
  return version === null ? "unavailable" : version ?? "loading";
}

export function ExactArtworkLabel({ projectId, image, resolved }: { projectId: string; image: ArtworkReference; resolved?: ArtworkResolution }) {
  const [detail, setDetail] = useState<{ request: string; version?: AssetVersion }>();
  const request = `${assetPath(projectId)}/${image.assetId}?versionId=${encodeURIComponent(image.versionId)}`;
  const load = resolved === undefined;
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    void assetRequest<AssetDetail>(request, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setDetail({ request, version: value.selected }); })
      .catch(() => { if (!controller.signal.aborted) setDetail({ request }); });
    return () => controller.abort();
  }, [load, request]);
  const current = detail?.request === request ? detail.version ?? "unavailable" : "loading";
  const status = resolved ?? current;
  const version = typeof status === "object" ? status : undefined;
  return <span className="artwork-exact">
    {version?.thumbnail && <img src={version.thumbnail.url} loading="lazy" width="56" height="44" alt={version.content.metadata.altText} />}
    <span>{version ? version.content.metadata.title : status === "unavailable" ? "Pinned artwork unavailable" : "Loading pinned artwork…"}
      <small>{version ? `v${version.version} · ` : ""}{image.versionId}</small></span>
  </span>;
}

function describeArtwork(asset: AssetSummary) {
  const d = asset.metadata.designation;
  return [
    d ? artworkRoles[d.role] : "Unclassified",
    d && "expressionKey" in d ? d.expressionKey : undefined,
    d && "stateKey" in d ? d.stateKey : undefined,
    asset.version ? `v${asset.version}` : undefined,
    asset.versionId.slice(0, 8),
  ].filter(Boolean).join(" · ");
}

function ArtworkChoices({ projectId, onSelect, defaultEligible }: { projectId: string;
  onSelect: (asset: AssetSummary) => void; defaultEligible?: boolean }) {
  const [search, setSearch] = useState(""), [filters, setFilters] = useState<ImageCatalogueFilters>({ approvedOnly: true, defaultEligible });
  const [showBindings, setShowBindings] = useState(false);
  const catalogue = useArtworkCatalogue(projectId, search, filters);
  const patch = (change: Partial<ImageCatalogueFilters>) => setFilters(current => ({ ...current, ...change }));
  const visible = catalogue.page?.items ?? [];
  return <>
    <label>Search approved artwork<input autoFocus type="search" maxLength={200} value={search} onChange={e => setSearch(e.target.value)} /></label>
    <label>Artwork role<select value={filters.role ?? ""} onChange={e => patch({ role: (e.target.value || undefined) as ImageAssetRole | undefined })}>
      <option value="">All roles</option>{artworkRoleOptions}
    </select></label>
    <button type="button" aria-expanded={showBindings} onClick={() => setShowBindings(current => !current)}>Artwork filters</button>
    {showBindings && <div className="artwork-filter-grid">
      <ArtworkBindingSelect base={assetPath(projectId)} kind="character" label="Artwork character" value={filters.characterId} onChange={characterId => patch({ characterId })} />
      <ArtworkBindingSelect base={assetPath(projectId)} kind="location" label="Artwork location" value={filters.locationId} onChange={locationId => patch({ locationId })} />
      <ArtworkVariantFilter label="Expression key" value={filters.expressionKey} onChange={expressionKey => patch({ expressionKey })} />
      <ArtworkVariantFilter label="State key" value={filters.stateKey} onChange={stateKey => patch({ stateKey })} />
      <button type="button" onClick={() => patch(emptyArtworkBindingFilters)}>Clear binding filters</button>
    </div>}
    <ArtworkCatalogueStatus catalogue={catalogue} />
    <ul className="artwork-choices">{visible.map(asset => <li key={asset.versionId}>
      <button type="button" onClick={() => onSelect(asset)}>
        <img src={asset.thumbnailUrl} alt="" width="56" height="44" loading="lazy" />
        <span>{asset.metadata.title}<small>{describeArtwork(asset)}</small></span>
      </button>
    </li>)}</ul>
    <ArtworkPagination catalogue={catalogue} />
  </>;
}

export function ArtworkVariantFilter({ label, value, onChange }: { label: string; value?: string; onChange: (value: string | undefined) => void }) {
  return <label>{label}<input maxLength={60} value={value ?? ""} aria-invalid={isInvalidVariant(value) || undefined}
    onChange={e => onChange(e.target.value || undefined)} /></label>;
}

export function ArtworkPicker({ projectId, label, image, resolved, onSelect, onClear, defaultEligible }: {
  projectId: string; label: string; image?: ArtworkReference | null; resolved?: ArtworkResolution; onSelect: (asset: AssetSummary) => void;
  onClear?: () => void; defaultEligible?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId(), trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  return <div className="artwork-picker" role="group" aria-label={label} onKeyDown={e => {
    if (e.key === "Escape" && open) { e.stopPropagation(); close(); }
  }}>
    {image && <ExactArtworkLabel projectId={projectId} image={image} resolved={resolved} />}
    <div className="artwork-picker-actions">
      <button type="button" ref={trigger} aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(value => !value)}>{label}</button>
      {image && onClear && <button type="button" onClick={() => { close(); onClear(); }}>Clear image</button>}
    </div>
    {open && <div id={id} className="artwork-picker-panel">
      <ArtworkChoices projectId={projectId} defaultEligible={defaultEligible} onSelect={asset => { close(); onSelect(asset); }} />
      <button type="button" onClick={close}>Cancel artwork selection</button>
    </div>}
  </div>;
}
