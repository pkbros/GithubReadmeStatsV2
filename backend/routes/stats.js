const express = require("express");
const router = express.Router();
const { resolveStats } = require("../services/statsService");

// GET /api/stats/:username
router.get("/:username", async (req, res) => {
  const { username } = req.params;

  if (!username) {
    return res.status(400).json({ error: "Username is required" });
  }

  try {
    // Stale-while-revalidate (see services/statsService.js): stale stats are
    // returned immediately while fresh ones load in the background.
    const { data: statsData, source } = await resolveStats(username);

    res.setHeader("X-Cache", source.toUpperCase());
    res.json(statsData);
  } catch (error) {
    res
      .status(500)
      .json({ error: error.message || "Failed to fetch GitHub stats" });
  }
});

module.exports = router;
