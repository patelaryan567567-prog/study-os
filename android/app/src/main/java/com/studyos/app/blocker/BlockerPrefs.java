package com.studyos.app.blocker;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/** SharedPreferences store for blocker rules, per-day usage and focus mode. */
public class BlockerPrefs {
    private static final String PREFS = "studyos_blocker";
    private static final String KEY_RULES = "rules";
    private static final String KEY_USAGE = "usage";
    private static final String KEY_USAGE_DATE = "usageDate";
    private static final String KEY_BLOCKED_COUNT = "blockedCount";
    private static final String KEY_FOCUS = "focusMode";

    private final SharedPreferences prefs;
    private static BlockerPrefs instance;

    private BlockerPrefs(Context ctx) {
        prefs = ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static synchronized BlockerPrefs get(Context ctx) {
        if (instance == null) instance = new BlockerPrefs(ctx);
        return instance;
    }

    public List<BlockerRule> getRules() {
        List<BlockerRule> out = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(prefs.getString(KEY_RULES, "[]"));
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.getJSONObject(i);
                BlockerRule r = new BlockerRule();
                r.id = o.optString("id");
                r.name = o.optString("name");
                r.kind = o.optString("kind", "app");
                r.target = o.optString("target");
                r.dailyLimitMin = o.optInt("dailyLimitMin", 30);
                r.enabled = o.optBoolean("enabled", true);
                r.strict = o.optBoolean("strict", false);
                out.add(r);
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    public void setRules(List<BlockerRule> rules) {
        JSONArray arr = new JSONArray();
        try {
            if (rules != null) {
                for (BlockerRule r : rules) {
                    JSONObject o = new JSONObject();
                    o.put("id", r.id);
                    o.put("name", r.name);
                    o.put("kind", r.kind);
                    o.put("target", r.target);
                    o.put("dailyLimitMin", r.dailyLimitMin);
                    o.put("enabled", r.enabled);
                    o.put("strict", r.strict);
                    arr.put(o);
                }
            }
        } catch (Exception ignored) {
        }
        prefs.edit().putString(KEY_RULES, arr.toString()).apply();
    }

    private void ensureToday() {
        String todayStr = today();
        if (!todayStr.equals(prefs.getString(KEY_USAGE_DATE, ""))) {
            prefs.edit()
                    .putString(KEY_USAGE, "{}")
                    .putInt(KEY_BLOCKED_COUNT, 0)
                    .putString(KEY_USAGE_DATE, todayStr)
                    .apply();
        }
    }

    /** Returns today's usage map (seconds per package or normalized domain). Resets at midnight. */
    public synchronized Map<String, Integer> getUsage() {
        ensureToday();
        Map<String, Integer> usage = new ConcurrentHashMap<>();
        try {
            JSONObject o = new JSONObject(prefs.getString(KEY_USAGE, "{}"));
            Iterator<String> it = o.keys();
            while (it.hasNext()) {
                String k = it.next();
                usage.put(k, o.optInt(k, 0));
            }
        } catch (Exception ignored) {
        }
        return usage;
    }

    public synchronized void setUsage(Map<String, Integer> usage) {
        JSONObject o = new JSONObject();
        try {
            if (usage != null) {
                for (Map.Entry<String, Integer> e : usage.entrySet()) {
                    o.put(e.getKey(), e.getValue());
                }
            }
        } catch (Exception ignored) {
        }
        String todayStr = today();
        int blocked = todayStr.equals(prefs.getString(KEY_USAGE_DATE, ""))
                ? prefs.getInt(KEY_BLOCKED_COUNT, 0)
                : 0;
        prefs.edit()
                .putString(KEY_USAGE, o.toString())
                .putInt(KEY_BLOCKED_COUNT, blocked)
                .putString(KEY_USAGE_DATE, todayStr)
                .apply();
    }

    public synchronized int getBlockedCount() {
        ensureToday();
        return prefs.getInt(KEY_BLOCKED_COUNT, 0);
    }

    public synchronized int incrementBlockedCount() {
        ensureToday();
        int next = prefs.getInt(KEY_BLOCKED_COUNT, 0) + 1;
        prefs.edit().putInt(KEY_BLOCKED_COUNT, next).apply();
        return next;
    }

    public synchronized void resetUsage() {
        prefs.edit()
                .putString(KEY_USAGE, "{}")
                .putInt(KEY_BLOCKED_COUNT, 0)
                .putString(KEY_USAGE_DATE, today())
                .apply();
    }

    public boolean getFocusMode() {
        return prefs.getBoolean(KEY_FOCUS, false);
    }

    public void setFocusMode(boolean on) {
        prefs.edit().putBoolean(KEY_FOCUS, on).apply();
    }

    public boolean hasEnabledSiteRules() {
        for (BlockerRule r : getRules()) {
            if (r.enabled && "site".equals(r.kind) && !normalizeDomain(r.target).isEmpty()) {
                return true;
            }
        }
        return false;
    }

    /** Normalizes a URL or domain string into a lowercase bare hostname. */
    public static String normalizeDomain(String raw) {
        if (raw == null) return "";
        String s = raw.trim().toLowerCase(Locale.US);
        if (s.isEmpty()) return "";
        int schemeIdx = s.indexOf("://");
        if (schemeIdx >= 0) s = s.substring(schemeIdx + 3);
        int slashIdx = s.indexOf('/');
        if (slashIdx >= 0) s = s.substring(0, slashIdx);
        int queryIdx = s.indexOf('?');
        if (queryIdx >= 0) s = s.substring(0, queryIdx);
        int hashIdx = s.indexOf('#');
        if (hashIdx >= 0) s = s.substring(0, hashIdx);
        int colonIdx = s.indexOf(':');
        if (colonIdx >= 0) s = s.substring(0, colonIdx);
        while (s.endsWith(".")) s = s.substring(0, s.length() - 1);
        if (s.startsWith("www.")) s = s.substring(4);
        if (s.isEmpty() || !s.contains(".")) return "";
        return s;
    }

    /**
     * Returns the rule currently blocking the supplied DNS domain (respecting
     * focus mode and per-rule daily limits), or null if allowed.
     */
    public BlockerRule blockedRuleForDomain(String rawDomain) {
        String dn = normalizeDomain(rawDomain);
        if (dn.isEmpty()) return null;
        boolean focus = getFocusMode();
        Map<String, Integer> usage = getUsage();
        for (BlockerRule r : getRules()) {
            if (!r.enabled || !"site".equals(r.kind)) continue;
            String bn = normalizeDomain(r.target);
            if (bn.isEmpty()) continue;
            if (!dn.equals(bn) && !dn.endsWith("." + bn)) continue;
            int used = usage.getOrDefault(bn, 0);
            if (r.target != null && !r.target.equalsIgnoreCase(bn)) {
                used = Math.max(used, usage.getOrDefault(r.target.trim().toLowerCase(Locale.US), 0));
            }
            if (focus || r.dailyLimitMin == 0 || used >= r.dailyLimitMin * 60) {
                return r;
            }
        }
        return null;
    }

    /** Currently-blocked domains (respecting focus mode & daily limits) for DNS filtering. */
    public static List<String> dnsDomains(Context ctx) {
        BlockerPrefs prefs = get(ctx);
        boolean focus = prefs.getFocusMode();
        Map<String, Integer> usage = prefs.getUsage();
        Set<String> out = new LinkedHashSet<>();
        for (BlockerRule r : prefs.getRules()) {
            if (!r.enabled || !"site".equals(r.kind)) continue;
            String bn = normalizeDomain(r.target);
            if (bn.isEmpty()) continue;
            int used = usage.getOrDefault(bn, 0);
            if (r.target != null && !r.target.equalsIgnoreCase(bn)) {
                used = Math.max(used, usage.getOrDefault(r.target.trim().toLowerCase(Locale.US), 0));
            }
            if (focus || r.dailyLimitMin == 0 || used >= r.dailyLimitMin * 60) {
                out.add(bn);
            }
        }
        return new ArrayList<>(out);
    }

    private static String today() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
    }
}
