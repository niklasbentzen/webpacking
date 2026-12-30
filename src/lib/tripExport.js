import { gpx as gpxToGeoJSON } from "@tmcw/togeojson";
import { strToU8, Zip, ZipDeflate } from "fflate";
import { pb } from "./pb";
import { fitDataToTrackPoints, parseFitArrayBuffer } from "./activities";
import { fetchWithRetry, mapWithConcurrency } from "./httpRetry";

const DOWNLOAD_CONCURRENCY = 4;

// A track is an array of lines; a line is an array of
// { lng, lat, ele: number|null, time: ISO string|null }.

// ─── Reading tracks ───────────────────────────────────────────────────────────

async function fetchActivityFile(activity, field) {
  const res = await fetchWithRetry(pb.files.getURL(activity, activity[field]));
  if (!res.ok) throw new Error(`could not download ${activity[field]} (HTTP ${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

function cleanLines(lines) {
  return lines
    .map((line) => line.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng)))
    .filter((line) => line.length >= 2);
}

function linesFromGeoJson(geoJson) {
  const lines = [];
  for (const feature of geoJson?.features || []) {
    const geometry = feature?.geometry;
    if (geometry?.type === "LineString") lines.push(geometry.coordinates);
    if (geometry?.type === "MultiLineString") lines.push(...geometry.coordinates);
  }
  return cleanLines(
    lines.map((coords) =>
      coords.map(([lng, lat, ele]) => ({
        lng,
        lat,
        ele: Number.isFinite(ele) ? ele : null,
        time: null,
      })),
    ),
  );
}

function linesFromGpx(bytes) {
  const xml = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/xml");
  return linesFromGeoJson(gpxToGeoJSON(xml));
}

async function linesFromFit(bytes) {
  return cleanLines([fitDataToTrackPoints(await parseFitArrayBuffer(bytes.buffer))]);
}

// Reads an activity's files on demand, downloading each at most once.
function createActivityReader(activity) {
  const downloads = {};
  const read = (field) => (downloads[field] ??= fetchActivityFile(activity, field));

  async function originalLines() {
    let lastError = null;
    for (const [field, parse] of [["gpxFile", linesFromGpx], ["fitFile", linesFromFit]]) {
      if (!activity[field]) continue;
      try {
        const lines = await parse(await read(field));
        if (lines.length) return lines;
        lastError = new Error(`no track found in ${activity[field]}`);
      } catch (err) {
        lastError = err;
      }
    }
    if (lastError) throw lastError;
    return null;
  }

  async function storedLines() {
    if (!activity.geoJSON) return null;
    const lines = linesFromGeoJson(JSON.parse(new TextDecoder().decode(await read("geoJSON"))));
    return lines.length ? lines : null;
  }

  // Uses the preferred source, falling back to the other one. `note` explains
  // any fallback that costs detail.
  async function lines(preferOriginal) {
    if (!preferOriginal) {
      const stored = await storedLines().catch(() => null);
      const result = stored ?? (await originalLines());
      if (!result) throw new Error("no track data stored");
      return { lines: result, note: null };
    }

    let reason = "no original file stored";
    try {
      const original = await originalLines();
      if (original) return { lines: original, note: null };
    } catch (err) {
      reason = err?.message || String(err);
    }
    const stored = await storedLines();
    if (!stored) throw new Error(reason);
    return { lines: stored, note: `used the simplified web route (${reason})` };
  }

  return { read, lines };
}

// ─── Writing tracks ───────────────────────────────────────────────────────────

function toPosition(p) {
  return p.ele == null ? [p.lng, p.lat] : [p.lng, p.lat, p.ele];
}

function toFeatureCollectionBytes(geometry, properties) {
  return strToU8(
    JSON.stringify({
      type: "FeatureCollection",
      features: [{ type: "Feature", properties, geometry }],
    }),
  );
}

function activityGeoJson(activity, stage, lines) {
  const coords = lines.map((line) => line.map(toPosition));
  const geometry =
    coords.length === 1
      ? { type: "LineString", coordinates: coords[0] }
      : { type: "MultiLineString", coordinates: coords };
  return toFeatureCollectionBytes(geometry, {
    stage: stage.name,
    type: activity.type || null,
    startTime: activity.startTime || null,
    endTime: activity.endTime || null,
    distanceM: activity.distanceM || 0,
    elevationGainM: activity.elevationGainM || 0,
  });
}

// One continuous line through all of the stage's activities, in time order.
function stageGeoJson(stage, activities, tracks) {
  const coordinates = [];
  for (const lines of tracks) {
    for (const line of lines) {
      for (const p of line) coordinates.push(toPosition(p));
    }
  }
  const sum = (key) => activities.reduce((total, a) => total + (a[key] || 0), 0);
  return toFeatureCollectionBytes(
    { type: "LineString", coordinates },
    {
      stage: stage.name,
      startDate: stage.startDate || null,
      types: [...new Set(activities.map((a) => a.type).filter(Boolean))],
      activityCount: activities.length,
      distanceM: sum("distanceM"),
      elevationGainM: sum("elevationGainM"),
    },
  );
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function toGpx(name, type, lines) {
  const segments = lines.map((line) => {
    const points = line.map((p) => {
      const ele = p.ele == null ? "" : `<ele>${p.ele}</ele>`;
      const time = p.time ? `<time>${p.time}</time>` : "";
      return `<trkpt lat="${p.lat}" lon="${p.lng}">${ele}${time}</trkpt>`;
    });
    return `<trkseg>\n${points.join("\n")}\n</trkseg>`;
  });
  return strToU8(
    `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="webpacking" xmlns="http://www.topografix.com/GPX/1/1">
<trk>
<name>${escapeXml(name)}</name>
${type ? `<type>${escapeXml(type)}</type>\n` : ""}${segments.join("\n")}
</trk>
</gpx>
`,
  );
}

// ─── Naming and ordering ──────────────────────────────────────────────────────

function safeFileName(name, fallback) {
  const cleaned = (name || "")
    .replace(/[^\p{L}\p{M}\p{N} _-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return cleaned || fallback;
}

// Ascending by date string, undated last.
function byDate(key) {
  return (a, b) => {
    if (!a[key] || !b[key]) return (a[key] ? 0 : 1) - (b[key] ? 0 : 1);
    return a[key].localeCompare(b[key]);
  };
}

function numbered(index, count) {
  return String(index + 1).padStart(Math.max(2, String(count).length), "0");
}

// ─── Zip ──────────────────────────────────────────────────────────────────────

// Compresses each file as it's added, so raw files needn't all stay in memory.
function createZip() {
  const chunks = [];
  let fileCount = 0;
  let zipError = null;
  const zip = new Zip((err, chunk) => {
    if (err) zipError = err;
    else chunks.push(chunk);
  });
  return {
    add(path, bytes) {
      const entry = new ZipDeflate(path, { level: 6 });
      zip.add(entry);
      entry.push(bytes, true);
      fileCount++;
    },
    finish() {
      zip.end();
      if (zipError) throw zipError;
      return { blob: new Blob(chunks, { type: "application/zip" }), fileCount };
    },
  };
}

// ─── Export ───────────────────────────────────────────────────────────────────

/**
 * Builds a zip with a trip's activity data.
 *
 * @param trip trip record
 * @param options.bundle "activities" (separate files per activity) or "stages"
 *   (one GeoJSON per stage, activities merged into a single line)
 * @param options.formats { gpx, fit, geojson } — only used for "activities"
 * @param options.fullResolution build GeoJSON from the original GPX/FIT files
 *   instead of the size-capped web version
 * @param options.onProgress called with (done, total) activities
 * @returns { blob, filename, fileCount, notes } — notes lists anything skipped,
 *   converted from a lesser source, or failed
 */
export async function exportTrip(trip, { bundle, formats, fullResolution, onProgress }) {
  const stages = await pb.collection("stages").getFullList({
    filter: pb.filter("trip = {:trip}", { trip: trip.id }),
  });
  stages.sort(byDate("startDate"));

  const activities = await pb.collection("activities").getFullList({
    filter: pb.filter("stage.trip = {:trip}", { trip: trip.id }),
  });
  activities.sort(byDate("startTime"));

  const jobs = stages.flatMap((stage, stageIndex) => {
    const stageLabel = `${numbered(stageIndex, stages.length)} ${safeFileName(stage.name, "Stage")}`;
    const own = activities.filter((a) => a.stage === stage.id);
    return own.map((activity, i) => {
      const date = activity.startTime ? `${activity.startTime.slice(0, 10)} ` : "";
      const label = `${numbered(i, own.length)} ${date}${safeFileName(activity.type, "Activity")}`;
      return { stage, activity, stageLabel, label, path: `${stageLabel}/${label}` };
    });
  });

  const zip = createZip();
  const notes = [];
  let done = 0;
  onProgress?.(0, jobs.length);

  async function exportActivity({ stage, activity, path }) {
    const reader = createActivityReader(activity);

    async function attempt(format, build) {
      try {
        const { bytes, note } = await build();
        zip.add(`${path}.${format}`, bytes);
        if (note) notes.push(`${path}.${format}: ${note}`);
      } catch (err) {
        notes.push(`${path}.${format}: skipped, ${err?.message || err}`);
      }
    }

    if (formats.gpx) {
      await attempt("gpx", async () => {
        if (activity.gpxFile) return { bytes: await reader.read("gpxFile") };
        const { lines, note } = await reader.lines(true);
        return {
          bytes: toGpx(`${stage.name} – ${activity.type || "Activity"}`, activity.type, lines),
          note: note && `${note}, so it has no timestamps`,
        };
      });
    }
    if (formats.fit) {
      await attempt("fit", async () => {
        if (!activity.fitFile) throw new Error("no FIT file was uploaded");
        return { bytes: await reader.read("fitFile") };
      });
    }
    if (formats.geojson) {
      await attempt("geojson", async () => {
        const { lines, note } = await reader.lines(fullResolution);
        return { bytes: activityGeoJson(activity, stage, lines), note };
      });
    }
  }

  // Merged stages: each job yields its track, and the stage file is written
  // once its last activity is in.
  const pendingStages = new Map();
  for (const job of jobs) {
    const entry = pendingStages.get(job.stage.id) || { jobs: [], tracks: new Map() };
    entry.jobs.push(job);
    pendingStages.set(job.stage.id, entry);
  }

  async function collectForStage(job) {
    const entry = pendingStages.get(job.stage.id);
    try {
      const { lines, note } = await createActivityReader(job.activity).lines(fullResolution);
      entry.tracks.set(job, lines);
      if (note) notes.push(`${job.path}: ${note}`);
    } catch (err) {
      entry.tracks.set(job, null);
      notes.push(`${job.path}: left out of the stage, ${err?.message || err}`);
    }
    if (entry.tracks.size < entry.jobs.length) return;

    const included = entry.jobs.filter((j) => entry.tracks.get(j));
    if (included.length) {
      zip.add(
        `${job.stageLabel}.geojson`,
        stageGeoJson(
          job.stage,
          included.map((j) => j.activity),
          included.map((j) => entry.tracks.get(j)),
        ),
      );
    }
    pendingStages.delete(job.stage.id);
  }

  await mapWithConcurrency(jobs, DOWNLOAD_CONCURRENCY, async (job) => {
    await (bundle === "stages" ? collectForStage(job) : exportActivity(job));
    onProgress?.(++done, jobs.length);
  });

  notes.sort();
  return {
    ...zip.finish(),
    notes,
    filename: `${safeFileName(trip.name, "trip")} - ${bundle}.zip`,
  };
}
