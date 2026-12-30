import { useState } from "react";
import { DownloadSimpleIcon } from "@phosphor-icons/react";
import { exportTrip } from "../../lib/tripExport";
import { describeError } from "../../lib/activitiesV2";
import admin from "../../pages/admin/Admin.module.css";
import s from "./AdminTripExport.module.css";

const BUNDLES = [
  {
    key: "activities",
    title: "Each activity separately",
    desc: "One folder per stage, with a file per activity and file type",
  },
  {
    key: "stages",
    title: "One GeoJSON per stage",
    desc: "All of a stage's activities merged into a single line",
  },
];

const FORMATS = [
  {
    key: "gpx",
    title: "GPX",
    desc: "Original file, or converted from FIT or GeoJSON when there is none",
  },
  { key: "fit", title: "FIT", desc: "Original file, only where one was uploaded" },
  { key: "geojson", title: "GeoJSON", desc: "Route line" },
];

const RESOLUTIONS = [
  {
    key: "full",
    title: "Full resolution",
    desc: "Every recorded point, with elevation, from the original GPX/FIT",
  },
  { key: "web", title: "Web version", desc: "The smaller, simplified route stored for the map" },
];

function Option({ type, name, option, checked, onChange, disabled }) {
  return (
    <label className={s.option}>
      <input
        type={type}
        name={name}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
      />
      <span>
        <span className={admin.checkboxTitle}>{option.title}</span>
        <span className={admin.checkboxDesc}>{option.desc}</span>
      </span>
    </label>
  );
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export default function AdminTripExport({ trip }) {
  const [bundle, setBundle] = useState("activities");
  const [formats, setFormats] = useState({ gpx: true, fit: true, geojson: true });
  const [resolution, setResolution] = useState("full");

  const [isExporting, setIsExporting] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);

  const perActivity = bundle === "activities";
  const includesGeoJson = !perActivity || formats.geojson;
  const hasFormat = !perActivity || Object.values(formats).some(Boolean);

  async function handleExport() {
    setIsExporting(true);
    setProgress(null);
    setError("");
    setResult(null);
    try {
      const { blob, filename, fileCount, notes } = await exportTrip(trip, {
        bundle,
        formats,
        fullResolution: resolution === "full",
        onProgress: (done, total) => setProgress({ done, total }),
      });
      if (fileCount) downloadBlob(blob, filename);
      setResult({ fileCount, notes });
    } catch (err) {
      setError(`Export failed: ${describeError(err)}`);
    } finally {
      setIsExporting(false);
    }
  }

  return (
    <div className={admin.section}>
      <span className={admin.eyebrow}>Export activity data</span>

      <fieldset className={`${admin.field} ${s.group}`} disabled={isExporting}>
        <legend>Bundle</legend>
        {BUNDLES.map((option) => (
          <Option
            key={option.key}
            type="radio"
            name="export-bundle"
            option={option}
            checked={bundle === option.key}
            onChange={() => setBundle(option.key)}
          />
        ))}
      </fieldset>

      {perActivity && (
        <fieldset className={`${admin.field} ${s.group}`} disabled={isExporting}>
          <legend>File types</legend>
          {FORMATS.map((option) => (
            <Option
              key={option.key}
              type="checkbox"
              option={option}
              checked={formats[option.key]}
              onChange={(checked) => setFormats((prev) => ({ ...prev, [option.key]: checked }))}
            />
          ))}
        </fieldset>
      )}

      {includesGeoJson && (
        <fieldset className={`${admin.field} ${s.group}`} disabled={isExporting}>
          <legend>GeoJSON detail</legend>
          {RESOLUTIONS.map((option) => (
            <Option
              key={option.key}
              type="radio"
              name="export-resolution"
              option={option}
              checked={resolution === option.key}
              onChange={() => setResolution(option.key)}
            />
          ))}
        </fieldset>
      )}

      <button type="button" onClick={handleExport} disabled={isExporting || !hasFormat}>
        <DownloadSimpleIcon size={14} weight="bold" />
        {isExporting
          ? progress
            ? `Exporting… ${progress.done}/${progress.total}`
            : "Exporting…"
          : "Export .zip"}
      </button>

      {error && <span className={admin.statusError}>{error}</span>}
      {result && (
        <span className={admin.statusMsg} role="status">
          {result.fileCount
            ? `Exported ${result.fileCount} ${result.fileCount === 1 ? "file" : "files"}.`
            : "Nothing to export with these options."}
        </span>
      )}
      {result?.notes.length > 0 && (
        <details className={s.notes}>
          <summary>
            {result.notes.length} {result.notes.length === 1 ? "note" : "notes"} about skipped or
            substituted files
          </summary>
          <ul>
            {result.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
