"""Fixtures communes."""

from __future__ import annotations

import pytest


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(enable_custom_integrations):
    """Active les intégrations personnalisées."""
    yield


@pytest.fixture(autouse=True)
def quiet_asyncio_debug():
    """Le temps figé fait croire à asyncio que les tâches sont lentes."""
    import logging

    logging.getLogger("asyncio").setLevel(logging.ERROR)
    yield
