"""
EESA Engineering Consultancy — Billing & Voucher backend
=========================================================
Runs fully offline. Serves the billing page and talks to a
local MongoDB instance (mongodb://127.0.0.1:27017) — no
internet connection is used anywhere in this file.

Run with:  python app.py
Then open: http://127.0.0.1:5000

Designed to comfortably hold lakhs (100,000+) of customer
and voucher records on a normal Windows PC, using indexes
on the fields that get searched (phone, name, voucher_no).
"""

from flask import Flask, render_template, request, jsonify
from pymongo import MongoClient, ASCENDING, TEXT
from pymongo.errors import ServerSelectionTimeoutError
from datetime import datetime
import math

app = Flask(__name__)

# ---------------------------------------------------------
# MongoDB connection — local only, default port, no auth.
# If you later add a username/password to MongoDB, update
# this connection string to match (see SETUP_GUIDE.txt).
# ---------------------------------------------------------
MONGO_URI = "mongodb://127.0.0.1:27017"
DB_NAME = "eesa_billing"

client = None
db = None

def get_db():
    """Lazily connect to MongoDB and cache the handle."""
    global client, db
    if db is None:
        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=2000)
        db = client[DB_NAME]
        ensure_indexes(db)
    return db


def ensure_indexes(database):
    """
    Create indexes so that searching by phone/name/voucher_no
    stays fast even with lakhs of records. This runs once per
    process start — safe to call repeatedly, Mongo no-ops if
    the index already exists.
    """
    database.customers.create_index([("phone", ASCENDING)], unique=True)
    database.customers.create_index([("name", TEXT)])
    database.vouchers.create_index([("voucher_no", ASCENDING)], unique=True)
    database.vouchers.create_index([("customer.phone", ASCENDING)])
    database.vouchers.create_index([("date_created", ASCENDING)])
    database.vouchers.create_index([
        ("customer.name", TEXT),
        ("customer.phone", TEXT),
        ("voucher_no", TEXT),
    ])


# ---------------------------------------------------------
# Page route
# ---------------------------------------------------------
@app.route("/")
def index():
    return render_template("index.html")


# ---------------------------------------------------------
# Health check — used by the frontend status pill
# ---------------------------------------------------------
@app.route("/api/health")
def health():
    try:
        database = get_db()
        database.command("ping")
        customer_count = database.customers.count_documents({})
        return jsonify({"mongo_connected": True, "customer_count": customer_count})
    except ServerSelectionTimeoutError:
        return jsonify({"mongo_connected": False, "customer_count": 0})
    except Exception as e:
        return jsonify({"mongo_connected": False, "customer_count": 0, "error": str(e)})


# ---------------------------------------------------------
# Save a voucher (and upsert the customer record)
# ---------------------------------------------------------
@app.route("/api/vouchers", methods=["POST"])
def create_voucher():
    try:
        data = request.get_json(force=True)

        required = ["voucher_no", "date", "customer", "items", "grand_total"]
        for field in required:
            if field not in data:
                return jsonify({"error": f"Missing field: {field}"}), 400

        customer = data["customer"]
        if not customer.get("name") or not customer.get("phone"):
            return jsonify({"error": "Customer name and phone are required"}), 400

        database = get_db()

        # Upsert customer — one record per phone number, lakhs-scale safe
        # because phone has a unique index.
        database.customers.update_one(
            {"phone": customer["phone"]},
            {
                "$set": {
                    "name": customer["name"],
                    "phone": customer["phone"],
                    "address": customer.get("address", ""),
                    "gstin": customer.get("gstin", ""),
                    "last_billed": data["date"],
                },
                "$setOnInsert": {"created_at": datetime.now().isoformat()},
                "$inc": {"voucher_count": 1},
            },
            upsert=True,
        )

        data["date_created"] = datetime.now().isoformat()
        database.vouchers.insert_one(data)

        return jsonify({"ok": True, "voucher_no": data["voucher_no"]})

    except Exception as e:
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------------
# Customer search (used by the autocomplete box while billing)
# ---------------------------------------------------------
@app.route("/api/customers/search")
def search_customers():
    q = request.args.get("q", "").strip()
    if not q:
        return jsonify({"results": []})

    try:
        database = get_db()
        # Match on phone prefix or name substring — works well up to
        # lakhs of rows because phone is indexed and name has a text index.
        results = list(database.customers.find(
            {
                "$or": [
                    {"phone": {"$regex": "^" + q}},
                    {"name": {"$regex": q, "$options": "i"}},
                ]
            },
            {"_id": 0},
        ).limit(8))
        return jsonify({"results": results})
    except Exception as e:
        return jsonify({"results": [], "error": str(e)})


# ---------------------------------------------------------
# Voucher listing — recent + paginated
# ---------------------------------------------------------
@app.route("/api/vouchers/recent")
def recent_vouchers():
    try:
        page = max(1, int(request.args.get("page", 1)))
        limit = min(100, int(request.args.get("limit", 20)))
        skip = (page - 1) * limit

        database = get_db()
        total = database.vouchers.count_documents({})
        cursor = (
            database.vouchers.find({}, {"_id": 0})
            .sort("date_created", -1)
            .skip(skip)
            .limit(limit)
        )
        return jsonify({"results": list(cursor), "total": total, "page": page})
    except Exception as e:
        return jsonify({"results": [], "total": 0, "error": str(e)})


# ---------------------------------------------------------
# Total sales — sum of grand_total across every saved voucher.
# Uses MongoDB's aggregation pipeline so the sum is computed
# inside the database itself (fast even at lakhs of records,
# since it never has to load every document into Python).
# ---------------------------------------------------------
@app.route("/api/sales/total")
def total_sales():
    try:
        database = get_db()
        pipeline = [
            {"$group": {
                "_id": None,
                "total_revenue": {"$sum": "$grand_total"},
                "voucher_count": {"$sum": 1},
            }}
        ]
        result = list(database.vouchers.aggregate(pipeline))
        if result:
            return jsonify({
                "total_revenue": result[0]["total_revenue"],
                "voucher_count": result[0]["voucher_count"],
            })
        return jsonify({"total_revenue": 0, "voucher_count": 0})
    except Exception as e:
        return jsonify({"total_revenue": 0, "voucher_count": 0, "error": str(e)})
@app.route("/api/vouchers/search")
def search_vouchers():
    q = request.args.get("q", "").strip()
    page = max(1, int(request.args.get("page", 1)))
    limit = min(100, int(request.args.get("limit", 20)))
    skip = (page - 1) * limit

    if not q:
        return recent_vouchers()

    try:
        database = get_db()
        query = {
            "$or": [
                {"voucher_no": {"$regex": q, "$options": "i"}},
                {"customer.name": {"$regex": q, "$options": "i"}},
                {"customer.phone": {"$regex": q}},
            ]
        }
        total = database.vouchers.count_documents(query)
        cursor = (
            database.vouchers.find(query, {"_id": 0})
            .sort("date_created", -1)
            .skip(skip)
            .limit(limit)
        )
        return jsonify({"results": list(cursor), "total": total, "page": page})
    except Exception as e:
        return jsonify({"results": [], "total": 0, "error": str(e)})


if __name__ == "__main__":
    print("=" * 60)
    print(" EESA Engineering Consultancy — Billing Server")
    print(" Open this in your browser:  http://127.0.0.1:5000")
    print(" Press CTRL+C in this window to stop the server.")
    print("=" * 60)
    app.run(host="127.0.0.1", port=5000, debug=False)
