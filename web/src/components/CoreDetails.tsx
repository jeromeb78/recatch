import { Link } from "react-router-dom";
import { CORE_FIELDS, coreValues, missingCore } from "../lib/inventory";

/** The seven details of an item, with blanks marked, and a link to fill them in. */
export default function CoreDetails({ item, productId }: {
  item: { title?: string | null; brand?: string | null; mpn?: string | null; attributes?: Record<string, string> | null };
  productId?: string;
}) {
  const v = coreValues(item);
  const missing = missingCore(v);
  return (
    <div className="core-details">
      <dl>
        {CORE_FIELDS.map((f) => (
          <div key={f.key} className={v[f.key] ? "" : "missing"}>
            <dt>{f.label}</dt>
            <dd>{v[f.key] || <span className="need">needed</span>}</dd>
          </div>
        ))}
      </dl>
      {missing.length > 0 && productId && (
        <Link className="btn sm" to={`/inventory/${productId}?edit=1`}>Fill in {missing.length} missing</Link>
      )}
    </div>
  );
}
