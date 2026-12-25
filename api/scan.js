import { isValidAddress, scanAddress } from "../lib/ink.js";

export default async function handler(req, res) {
  const address = req.query?.address;
  if (!isValidAddress(address || "")) {
    return res.status(400).json({ error: "Paste a valid Ink address (0x followed by 40 hex characters)." });
  }
  try {
    const data = await scanAddress(address);
    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=300");
    return res.status(200).json(data);
  } catch (e) {
    console.error("scan failed:", e?.message);
    return res.status(502).json({ error: "Could not reach the Ink network just now. Try again in a moment." });
  }
}
