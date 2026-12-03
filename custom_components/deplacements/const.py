"""Constantes de l'intégration Déplacements."""

from __future__ import annotations

DOMAIN = "deplacements"
VERSION = "1.3.0"

# Options
CONF_ENTITIES = "entities"
CONF_MAX_ACCURACY = "max_accuracy"
CONF_MIN_DISTANCE = "min_distance"
CONF_STOP_RADIUS = "stop_radius"
CONF_STOP_MIN_DURATION = "stop_min_duration"
CONF_RETENTION_DAYS = "retention_days"

DEFAULT_MAX_ACCURACY = 100  # m : les positions moins précises sont ignorées
DEFAULT_MIN_DISTANCE = 10  # m : déplacement minimal pour enregistrer un point
DEFAULT_STOP_RADIUS = 100  # m : rayon d'un arrêt
DEFAULT_STOP_MIN_DURATION = 10  # min : durée minimale d'un arrêt
DEFAULT_RETENTION_DAYS = 0  # 0 = conservation illimitée

# Un point est quand même enregistré au moins toutes les 5 minutes
# si la position ne bouge pas (utile pour mesurer la durée des arrêts).
HEARTBEAT_SECONDS = 300

DB_FILENAME = "deplacements.db"

PANEL_URL_PATH = "deplacements"
PANEL_TITLE = "Déplacements"
PANEL_ICON = "mdi:map-marker-path"
PANEL_ELEMENT = "deplacements-panel"
STATIC_URL = "/deplacements_static"
GPX_URL = "/api/deplacements/gpx"

# À incrémenter quand l'algorithme de calcul change : le cache est alors recalculé.
CACHE_VERSION = 2

SIGNAL_TODAY_UPDATED = f"{DOMAIN}_today_updated"

PERIODS = ("day", "week", "month", "year")

SERVICE_IMPORT_HISTORY = "import_history"
SERVICE_DELETE_DATA = "delete_data"
SERVICE_PURGE_BEFORE = "purge_before"
