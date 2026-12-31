"""
MerchantPortal Discussion Scraper — API-based (no DOM scraping).
Calls /portal-api/merchants/discussion?advertiserId=DOMAIN directly using session cookies.
"""
from playwright.sync_api import sync_playwright
import time, csv, json
from datetime import datetime
from collections import Counter

brands = [
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "altacocina-online",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
    "sample-store.example",
]

BASE      = "https://example.invalid"
CDP_URL   = "https://example.invalid"
PORTAL    = BASE + "/portal/brands"
DISC_API  = BASE + "/portal-api/merchants/discussion?advertiserId="


# ── Category logic ──────────────────────────────────────────────────────────

def go_live_sent_at(items: list) -> str:
    """Return the timestamp of 'Email sent: go_live' by email_sent_notification_processor, or ''."""
    from datetime import timezone
    for item in reversed(items):  # chronological order
        if (item.get("user") == "email_sent_notification_processor"
                and "go_live" in item.get("text", "").lower()):
            ts = item.get("timestamp", "")
            if ts:
                try:
                    dt = datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
                    local = datetime.fromtimestamp(dt.timestamp())
                    # M/D/YYYY, H:MM:SS AM/PM — strip leading zeros manually (cross-platform)
                    return f"{local.month}/{local.day}/{local.year}, {local.strftime('%I:%M:%S %p').lstrip('0')}"
                except Exception:
                    return ts
    return ""


def agent_ready_sent_at(items: list) -> str:
    """Return the timestamp of 'Email sent: agent_ready' by email_sent_notification_processor, or ''."""
    from datetime import timezone
    for item in reversed(items):
        if (item.get("user") == "email_sent_notification_processor"
                and "agent_ready" in item.get("text", "").lower()):
            ts = item.get("timestamp", "")
            if ts:
                try:
                    dt = datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
                    local = datetime.fromtimestamp(dt.timestamp())
                    return f"{local.month}/{local.day}/{local.year}, {local.strftime('%I:%M:%S %p').lstrip('0')}"
                except Exception:
                    return ts
    return ""


def ba_ready_sent_at(items: list) -> str:
    """Return the timestamp of 'Notification Sent: ba_ready' by notification_service, or ''."""
    from datetime import timezone
    for item in reversed(items):
        if (item.get("user") == "notification_service"
                and "ba_ready" in item.get("text", "").lower()):
            ts = item.get("timestamp", "")
            if ts:
                try:
                    dt = datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
                    local = datetime.fromtimestamp(dt.timestamp())
                    return f"{local.month}/{local.day}/{local.year}, {local.strftime('%I:%M:%S %p').lstrip('0')}"
                except Exception:
                    return ts
    return ""


def derive_category(items: list) -> tuple[str, str, str]:
    """
    items: list of discussion items (newest first) from /portal-api/merchants/discussion.
    Returns (mcp, category, reason).
    """
    if not items:
        return "No", "No Activity Found", "Discussion is empty — no entries found."

    users = [item.get("user", "") for item in items]
    unique_users = set(users)

    has_mcp        = "mcp_to_ba_upgrade_processor" in unique_users
    has_email_sent = "email_sent_notification_processor" in unique_users

    # Status changes in chronological order (items are newest-first, so reverse)
    status_changes = [it for it in reversed(items) if it.get("type") == "status_change"]
    current_status = ""
    if status_changes:
        last_text = status_changes[-1].get("text", "")
        import re
        m = re.search(r'to "([^"]+)"', last_text)
        if m:
            current_status = m.group(1)

    # Detect uninstall / reinstall from status change texts
    was_uninstalled = any(
        "merchant uninstalled" in it.get("text", "").lower()
        for it in items
        if it.get("type") == "status_change"
    )
    was_reinstalled = any(
        "reinstall_check" in it.get("text", "").lower()
        for it in items
    )

    # Check if email was sent BEFORE the uninstall (chronological check)
    email_sent_idx   = next((i for i, it in enumerate(list(reversed(items)))
                              if it.get("user") == "email_sent_notification_processor"), None)
    uninstall_idx    = next((i for i, it in enumerate(list(reversed(items)))
                              if "merchant uninstalled" in it.get("text", "").lower()
                              and it.get("type") == "status_change"), None)

    email_before_uninstall = (email_sent_idx is not None and uninstall_idx is not None
                               and email_sent_idx < uninstall_idx)

    # Build processor list for display
    seen, processors = set(), []
    for u in users:
        if u and u not in seen:
            seen.add(u)
            processors.append(u)

    # Build timeline string
    timeline_parts = []
    for sc in status_changes:
        txt = sc.get("text", "")
        by  = sc.get("user", "")
        ts  = sc.get("timestamp", "")[:10]
        timeline_parts.append(f"{txt} [{by}] {ts}")
    timeline = " → ".join(timeline_parts) if timeline_parts else "No status changes"

    if has_mcp:
        return "Yes", "MCP Triggered", f"mcp_to_ba_upgrade_processor was triggered. Current status: \"{current_status}\"."

    if has_email_sent and was_uninstalled and was_reinstalled:
        return ("No",
                "Sent → Uninstalled → Reinstalled, No Re-trigger",
                f"Email sent before uninstall (email_sent_notification_processor), then uninstalled, then reinstalled via reinstall_check. "
                f"mcp_to_ba_upgrade_processor was NOT re-triggered. Current status: \"{current_status}\".")

    if has_email_sent and was_uninstalled and not was_reinstalled:
        return ("No",
                "Sent → Uninstalled (No Reinstall)",
                f"Email sent (email_sent_notification_processor), then merchant uninstalled. No reinstall detected. "
                f"Current status: \"{current_status}\".")

    if has_email_sent and not was_uninstalled:
        # Detect whether a manual bulk_status_change pushed to Merchant Testing
        has_bulk_change = any(
            "bulk_status_change" in it.get("text", "").lower()
            for it in items
            if it.get("type") == "status_change"
        )
        # Detect regression: brand went back to Waitlisted/Processing after go_live
        regressed = any(
            "waitlisted" in it.get("text", "").lower()
            and it.get("type") == "status_change"
            and any(prev in it.get("text", "").lower() for prev in ["merchant testing", "flighting", "shipped"])
            for it in items
        )
        if has_bulk_change:
            return ("No",
                    "go_live Sent → Bulk Status Change (No MCP)",
                    f"go_live email was sent (email_sent_notification_processor), then brand was manually moved "
                    f"to Merchant Testing via bulk_status_change, bypassing mcp_to_ba_upgrade_processor. "
                    f"Current status: \"{current_status}\".")
        # If current status is Merchant Testing and email was sent, MCP just hasn't fired yet
        if current_status in ("Merchant Testing", "Flighting", "Shipped"):
            return ("No",
                    f"go_live Sent → {current_status} (No MCP)",
                    f"go_live email was sent (email_sent_notification_processor). Brand reached \"{current_status}\" "
                    f"but mcp_to_ba_upgrade_processor was never triggered.")
        sent_by = [u for u in unique_users if "email_sent" in u]
        return ("No",
                f"go_live Sent, No MCP (Status: {current_status or '?'})",
                f"Email sent by: {', '.join(sent_by)}. mcp_to_ba_upgrade_processor not triggered. "
                f"Current status: \"{current_status}\".")

    if was_uninstalled and was_reinstalled and not has_email_sent:
        return ("No",
                "Reinstalled, No Email Sent",
                f"Merchant reinstalled (reinstall_check) but no email was ever sent. "
                f"Current status: \"{current_status}\".")

    if was_uninstalled and not was_reinstalled:
        return ("No",
                "App Uninstalled",
                f"Merchant uninstalled and has not reinstalled. "
                f"Current status: \"{current_status}\".")

    # No email, no uninstall — break down by what happened
    if processors:
        has_tests_pass = any(
            "tests_finished_pass" in it.get("text", "").lower()
            for it in items
            if it.get("type") == "status_change"
        )
        has_bulk_change = any(
            "bulk_status_change" in it.get("text", "").lower()
            for it in items
            if it.get("type") == "status_change"
        )
        if has_tests_pass and has_bulk_change:
            return ("No",
                    "Tests Passed → Bulk Status Change (No Email)",
                    f"Tests passed (tests_finished_pass) but no email was ever sent. "
                    f"Brand was manually moved via bulk_status_change. Current status: \"{current_status}\".")
        if has_tests_pass:
            return ("No",
                    "Tests Passed, No Email Sent",
                    f"Tests passed (tests_finished_pass) but no email_sent_notification_processor found — "
                    f"email was never sent. Current status: \"{current_status}\".")
        if has_bulk_change:
            return ("No",
                    "Bulk Status Change Only (No Email, No MCP)",
                    f"Brand was manually moved via bulk_status_change. No email was sent and MCP not triggered. "
                    f"Current status: \"{current_status}\".")
        return ("No",
                f"Automation Only, No Email/MCP (Status: {current_status or '?'})",
                f"Processors fired but no email sent and no MCP triggered. "
                f"Processors: {', '.join(processors[:5])}. Current status: \"{current_status}\".")

    return "No", "No Activity Found", f"Discussion has entries but no recognizable automation. Current status: \"{current_status}\"."


# ── Connection helpers ───────────────────────────────────────────────────────

def connect(pw):
    for attempt in range(2):
        try:
            browser = pw.chromium.connect_over_cdp(CDP_URL)
            ctx     = browser.contexts[0]
            page    = ctx.new_page()
            # Navigate to portal once so session cookies are active
            page.goto(PORTAL, wait_until="domcontentloaded", timeout=15000)
            try:
                page.wait_for_load_state("networkidle", timeout=8000)
            except Exception:
                time.sleep(2)
            return browser, ctx, page
        except Exception as e:
            if attempt == 0:
                print(f"\n  [reconnect] {e} — retrying in 3s...")
                time.sleep(3)
            else:
                raise


def fetch_discussion(page, brand: str) -> list:
    """Call /portal-api/merchants/discussion?advertiserId=BRAND — returns list of items."""
    resp = page.request.fetch(DISC_API + brand, timeout=15000)
    if resp.status == 200:
        return resp.json()
    if resp.status == 404:
        return []
    raise RuntimeError(f"API returned {resp.status} for {brand}")


# ── CSV / Excel helpers ──────────────────────────────────────────────────────

FIELDS = ["Brand", "MCP", "Category", "Email Sent (go_live)", "Email Sent (agent_ready)", "BA Ready Notif.", "Processors Found", "Root Cause / Reason", "Timeline"]


def _append_csv(path, row):
    with open(path, "a", newline="", encoding="utf-8") as f:
        csv.DictWriter(f, fieldnames=FIELDS).writerow(row)


def _save_excel(results, timestamp):
    try:
        import openpyxl
        from openpyxl.styles import PatternFill, Font, Alignment

        green  = PatternFill(start_color="C6EFCE", end_color="C6EFCE", fill_type="solid")
        red    = PatternFill(start_color="FFC7CE", end_color="FFC7CE", fill_type="solid")
        orange = PatternFill(start_color="FFE0B2", end_color="FFE0B2", fill_type="solid")
        yellow = PatternFill(start_color="FFEB9C", end_color="FFEB9C", fill_type="solid")
        grey   = PatternFill(start_color="D9D9D9", end_color="D9D9D9", fill_type="solid")
        bold   = Font(bold=True)
        wrap   = Alignment(wrap_text=True, vertical="top")
        col_w  = [45, 8, 35, 22, 22, 22, 55, 80, 100]

        def row_fill(row):
            cat = row.get("Category", "").lower()
            if row["MCP"] == "Yes":              return green
            if "uninstall" in cat:               return orange
            if "bounce" in cat or "opted" in cat: return red
            if "pending" in cat or "stuck" in cat: return yellow
            if row["MCP"] == "Error":            return grey
            return red

        def add_sheet(wb, title, rows):
            ws = wb.create_sheet(title=title)
            ws.append(FIELDS)
            for cell in ws[1]: cell.font = bold
            for row in rows:
                ws.append([row.get(f, "") for f in FIELDS])
            for r in ws.iter_rows(min_row=2, max_row=ws.max_row):
                fill = row_fill(dict(zip(FIELDS, [c.value for c in r])))
                for cell in r:
                    cell.fill = fill
                    cell.alignment = wrap
            for i, w in enumerate(col_w, 1):
                ws.column_dimensions[ws.cell(1, i).column_letter].width = w

        wb = openpyxl.Workbook()
        wb.remove(wb.active)
        add_sheet(wb, "All Results", results)
        add_sheet(wb, "Stuck (No MCP)", [r for r in results if r["MCP"] == "No"])

        ws3 = wb.create_sheet("Summary")
        ws3.append(["MerchantPortal Discussion Scraper"])
        ws3.append(["Generated", datetime.now().strftime("%m/%d/%Y %H:%M")])
        ws3.append([])
        ws3.append(["Total brands",    len(results)])
        ws3.append(["MCP triggered",   sum(1 for r in results if r["MCP"] == "Yes")])
        ws3.append(["No MCP",          sum(1 for r in results if r["MCP"] == "No")])
        ws3.append(["Errors",          sum(1 for r in results if r["MCP"] == "Error")])
        ws3.append([])
        ws3.append(["Category", "Count"])
        for cat, cnt in Counter(r.get("Category") for r in results).most_common():
            ws3.append([cat, cnt])
        ws3.column_dimensions["A"].width = 45
        ws3.column_dimensions["B"].width = 10

        xlsx_path = f"brand_check_{timestamp}.xlsx"
        wb.save(xlsx_path)
        print(f"Saved Excel: {xlsx_path}")
    except ImportError:
        print("openpyxl not available — CSV only")


# ── Main ─────────────────────────────────────────────────────────────────────

def check_brands():
    total     = len(brands)
    timestamp = datetime.now().strftime("%Y-%m-%d_%H-%M-%S")
    csv_path  = f"brand_check_{timestamp}.csv"

    with open(csv_path, "w", newline="", encoding="utf-8") as f:
        csv.DictWriter(f, fieldnames=FIELDS).writeheader()

    results = []

    with sync_playwright() as pw:
        browser, ctx, page = connect(pw)
        print(f"Connected. Scanning {total} brands via API...\n")

        for i, brand in enumerate(brands, 1):
            print(f"[{i:3}/{total}] {brand}", end=" ... ", flush=True)

            # Reconnect if page closed
            if page.is_closed():
                try:
                    browser, ctx, page = connect(pw)
                    print("(reconnected)", end=" ", flush=True)
                except Exception as e:
                    print(f"ERROR reconnect: {e}")
                    row = {"Brand": brand, "MCP": "Error", "Category": "Error",
                           "Processors Found": "", "Root Cause / Reason": str(e)[:120],
                           "Timeline": ""}
                    results.append(row)
                    _append_csv(csv_path, row)
                    continue

            try:
                items      = fetch_discussion(page, brand)
                mcp, cat, reason = derive_category(items)
                go_live_ts     = go_live_sent_at(items)
                agent_ready_ts = agent_ready_sent_at(items)
                ba_ready_ts    = ba_ready_sent_at(items)

                # Build processors list from unique users
                seen, procs = set(), []
                for it in items:
                    u = it.get("user", "")
                    if u and u not in seen:
                        seen.add(u)
                        procs.append(u)

                # Build timeline from status changes (chronological)
                sc_texts = [it.get("text", "") for it in reversed(items)
                            if it.get("type") == "status_change"]
                timeline = " | ".join(sc_texts) if sc_texts else "none"

                print(f"[{cat}]{' go_live:' + go_live_ts if go_live_ts else ''}")
                row = {
                    "Brand":                    brand,
                    "MCP":                      mcp,
                    "Category":                 cat,
                    "Email Sent (go_live)":     go_live_ts,
                    "Email Sent (agent_ready)": agent_ready_ts,
                    "BA Ready Notif.":          ba_ready_ts,
                    "Processors Found":    ", ".join(procs) if procs else "none",
                    "Root Cause / Reason": reason,
                    "Timeline":            timeline[:500],
                }

            except Exception as e:
                err = str(e).split("\n")[0][:120]
                print(f"ERROR: {err}")
                row = {
                    "Brand": brand, "MCP": "Error", "Category": "Error",
                    "Email Sent (go_live)": "", "Email Sent (agent_ready)": "",
                    "BA Ready Notif.": "", "Processors Found": "",
                    "Root Cause / Reason": err, "Timeline": "",
                }

            results.append(row)
            _append_csv(csv_path, row)

        try:
            page.close()
        except Exception:
            pass

    print(f"\nSaved CSV: {csv_path}")
    _save_excel(results, timestamp)

    mcp_yes = sum(1 for r in results if r["MCP"] == "Yes")
    mcp_no  = sum(1 for r in results if r["MCP"] == "No")
    errors  = sum(1 for r in results if r["MCP"] == "Error")
    print(f"\nDone: {mcp_yes} MCP  |  {mcp_no} No MCP  |  {errors} Errors  |  {total} total")


if __name__ == "__main__":
    check_brands()
