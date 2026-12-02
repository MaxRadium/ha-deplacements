"""Stockage SQLite des positions (indépendant de l'historique Home Assistant).

Toutes les méthodes sont bloquantes : elles doivent être appelées dans un
exécuteur (hass.async_add_executor_job).
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator, Sequence
from contextlib import contextmanager, suppress
import json
import logging
import os
import sqlite3
from typing import Any

from .geo import Point

_SCHEMA = """
CREATE TABLE IF NOT EXISTS points (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_id TEXT NOT NULL,
    ts REAL NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    accuracy REAL,
    altitude REAL,
    speed REAL,
    state TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_points_entity_ts ON points(entity_id, ts);
CREATE INDEX IF NOT EXISTS idx_points_ts ON points(ts);
CREATE TABLE IF NOT EXISTS day_cache (
    entity_id TEXT NOT NULL,
    day TEXT NOT NULL,
    params TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (entity_id, day)
);
"""

_LOGGER = logging.getLogger(__name__)
_ACC_FILTER = "(accuracy IS NULL OR accuracy <= ?)"

PointRow = tuple[str, float, float, float, float | None, float | None, float | None, str | None]


class PointStore:
    """Base de données des positions."""

    def __init__(self, path: str) -> None:
        """Initialise le stockage."""
        self.path = path

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.path, timeout=30)
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def init(self) -> None:
        """Crée les tables si nécessaire."""
        with self._connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(_SCHEMA)

    # ------------------------------------------------------------------ écriture
    def insert_points(self, rows: Iterable[PointRow]) -> int:
        """Insère des points (doublons ignorés). Retourne le nombre inséré."""
        with self._connect() as conn:
            before = conn.total_changes
            conn.executemany(
                "INSERT OR IGNORE INTO points"
                " (entity_id, ts, lat, lon, accuracy, altitude, speed, state)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                rows,
            )
            return conn.total_changes - before

    def count_points(
        self, entity_ids: Sequence[str] | None, start_ts: float, end_ts: float
    ) -> int:
        """Nombre de points dans [start_ts, end_ts[."""
        sql = "SELECT COUNT(*) FROM points WHERE ts >= ? AND ts < ?"
        args: list[Any] = [start_ts, end_ts]
        if entity_ids:
            sql += f" AND entity_id IN ({','.join('?' * len(entity_ids))})"
            args.extend(entity_ids)
        with self._connect() as conn:
            return conn.execute(sql, args).fetchone()[0]

    def delete_points(
        self, entity_ids: Sequence[str] | None, start_ts: float, end_ts: float
    ) -> int:
        """Supprime les points dans [start_ts, end_ts[."""
        sql = "DELETE FROM points WHERE ts >= ? AND ts < ?"
        args: list[Any] = [start_ts, end_ts]
        if entity_ids:
            sql += f" AND entity_id IN ({','.join('?' * len(entity_ids))})"
            args.extend(entity_ids)
        with self._connect() as conn:
            return conn.execute(sql, args).rowcount

    def vacuum(self) -> bool:
        """Compacte la base pour rendre au disque l'espace libéré.

        Sans cela, SQLite garde les pages libérées pour les réutiliser :
        la base ne grossit plus, mais le fichier ne rétrécit pas.
        """
        conn = sqlite3.connect(self.path, timeout=60, isolation_level=None)
        try:
            conn.execute("VACUUM")
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.OperationalError as err:
            _LOGGER.warning("Compactage de la base impossible pour l'instant : %s", err)
            return False
        finally:
            conn.close()
        return True

    def size(self) -> int:
        """Taille sur disque en octets (base + journal WAL)."""
        total = 0
        for suffix in ("", "-wal", "-shm"):
            with suppress(OSError):
                total += os.path.getsize(self.path + suffix)
        return total

    def total_points(self) -> int:
        """Nombre total de positions, toutes entités confondues."""
        with self._connect() as conn:
            return conn.execute("SELECT COUNT(*) FROM points").fetchone()[0]

    # ------------------------------------------------------------------ lecture
    def last_point(self, entity_id: str) -> tuple[float, float, float] | None:
        """Dernier point enregistré (ts, lat, lon), toutes précisions confondues."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT ts, lat, lon FROM points WHERE entity_id = ?"
                " ORDER BY ts DESC LIMIT 1",
                (entity_id,),
            ).fetchone()
        return None if row is None else (row[0], row[1], row[2])

    def summary(self, entity_id: str) -> dict[str, Any]:
        """Nombre de points et dates extrêmes."""
        with self._connect() as conn:
            count, first, last = conn.execute(
                "SELECT COUNT(*), MIN(ts), MAX(ts) FROM points WHERE entity_id = ?",
                (entity_id,),
            ).fetchone()
        return {"count": count, "first": first, "last": last}

    def points_between(
        self, entity_id: str, start_ts: float, end_ts: float, max_accuracy: float
    ) -> list[Point]:
        """Points filtrés sur la précision dans [start_ts, end_ts[, triés."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT ts, lat, lon, accuracy FROM points"
                f" WHERE entity_id = ? AND ts >= ? AND ts < ? AND {_ACC_FILTER}"
                " ORDER BY ts",
                (entity_id, start_ts, end_ts, max_accuracy),
            ).fetchall()
        return [Point(*row) for row in rows]

    def prev_point(
        self, entity_id: str, ts: float, max_accuracy: float
    ) -> Point | None:
        """Dernier point valide strictement avant ts."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT ts, lat, lon, accuracy FROM points"
                f" WHERE entity_id = ? AND ts < ? AND {_ACC_FILTER}"
                " ORDER BY ts DESC LIMIT 1",
                (entity_id, ts, max_accuracy),
            ).fetchone()
        return None if row is None else Point(*row)

    def next_ts(self, entity_id: str, ts: float, max_accuracy: float) -> float | None:
        """Horodatage du premier point valide à partir de ts."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT ts FROM points"
                f" WHERE entity_id = ? AND ts >= ? AND {_ACC_FILTER}"
                " ORDER BY ts LIMIT 1",
                (entity_id, ts, max_accuracy),
            ).fetchone()
        return None if row is None else row[0]

    # ------------------------------------------------------------------ cache
    def cached_days(
        self, entity_id: str, first_day: str, last_day: str, params_key: str
    ) -> dict[str, dict[str, Any]]:
        """Journées déjà calculées (clé = date ISO)."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT day, data FROM day_cache"
                " WHERE entity_id = ? AND day BETWEEN ? AND ? AND params = ?",
                (entity_id, first_day, last_day, params_key),
            ).fetchall()
        return {day: json.loads(data) for day, data in rows}

    def store_days(
        self, entity_id: str, params_key: str, days: dict[str, dict[str, Any]]
    ) -> None:
        """Enregistre des journées calculées."""
        if not days:
            return
        with self._connect() as conn:
            conn.executemany(
                "INSERT OR REPLACE INTO day_cache (entity_id, day, params, data)"
                " VALUES (?, ?, ?, ?)",
                [
                    (entity_id, day, params_key, json.dumps(data, separators=(",", ":")))
                    for day, data in days.items()
                ],
            )

    def clear_cache(
        self,
        entity_ids: Sequence[str] | None = None,
        first_day: str | None = None,
        last_day: str | None = None,
    ) -> None:
        """Vide le cache (éventuellement pour certaines entités / journées)."""
        sql = "DELETE FROM day_cache WHERE 1 = 1"
        args: list[Any] = []
        if entity_ids:
            sql += f" AND entity_id IN ({','.join('?' * len(entity_ids))})"
            args.extend(entity_ids)
        if first_day is not None:
            sql += " AND day >= ?"
            args.append(first_day)
        if last_day is not None:
            sql += " AND day <= ?"
            args.append(last_day)
        with self._connect() as conn:
            conn.execute(sql, args)
