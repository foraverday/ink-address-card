import { networkPulse } from "../lib/ink.js";

export default async function handler(req, res) {
  try {
    const data = await networkPulse();
    res.setHeader("Cache-Control", "s-maxage=15, stale-while-revalidate=60");
    return res.status(200).json(data);
  } catch (e) {
    console.error("pulse failed:", e?.message);
    return res.status(502).json({ error: "Network pulse unavailable." });
  }
}
