# Licensed to the Apache Software Foundation (ASF) under one
# or more contributor license agreements.  See the NOTICE file
# distributed with this work for additional information
# regarding copyright ownership.  The ASF licenses this file
# to you under the Apache License, Version 2.0 (the
# "License"); you may not use this file except in compliance
# with the License.  You may obtain a copy of the License at
#
#   http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing,
# software distributed under the License is distributed on an
# "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
# KIND, either express or implied.  See the License for the
# specific language governing permissions and limitations
# under the License.
"""Mint short-lived MCP tokens for the logged-in user.

The MCP service only accepts ``Authorization: Bearer`` credentials and never
reads the Superset session cookie. The built-in chatbot runs in the browser,
so it asks this endpoint for a token bound to the current user, valid for a
few minutes, and sends it to a same-origin ``/mcp`` route. Every tool call
then runs as that user, with their roles and row-level security.

Signing: RS256 with ``BUILTIN_CHATBOT_MCP_JWT_PRIVATE_KEY`` when set (the MCP
service holds only the public key, ``MCP_JWT_PUBLIC_KEY``), otherwise HS256
with the shared ``MCP_JWT_SECRET``. The audience is ``MCP_JWT_AUDIENCE``.
"""

from __future__ import annotations

import time
import uuid
from typing import Any

import jwt
from flask import current_app, g
from flask.wrappers import Response
from flask_appbuilder.api import expose, protect, safe

from superset.extensions import security_manager
from superset.views.base_api import BaseSupersetApi

DEFAULT_TTL_SECONDS = 600
DEFAULT_CLIENT_CONFIG: dict[str, Any] = {
    # "webllm" runs in the browser; "openai" uses an OpenAI-compatible endpoint
    # (also the fallback when the browser has no WebGPU).
    "provider": "webllm",
    "webllm_model": "Qwen3-1.7B-q4f16_1-MLC",
    "openai_base_url": None,
    "openai_model": None,
    # Same-origin route the deployment forwards to the MCP service.
    "mcp_url": "/mcp",
    # Ask the person before each write tool runs. Off by default: writes run
    # as that person and land in an unsaved canvas draft.
    "confirm_writes": False,
}


def client_config(config: dict[str, Any]) -> dict[str, Any]:
    """The chat's client settings: defaults overlaid with
    ``BUILTIN_CHATBOT_CONFIG``. Never includes secrets."""
    overrides = config.get("BUILTIN_CHATBOT_CONFIG") or {}
    result = {
        key: overrides.get(key, default)
        for key, default in DEFAULT_CLIENT_CONFIG.items()
    }
    if "BUILTIN_CHATBOT_CONFIRM_WRITES" in config:
        result["confirm_writes"] = bool(config["BUILTIN_CHATBOT_CONFIRM_WRITES"])
    return result


MAX_TTL_SECONDS = 15 * 60


class ChatbotTokenError(Exception):
    """The deployment isn't configured to mint MCP tokens."""


def build_mcp_token(username: str, config: dict[str, Any], now: int) -> dict[str, Any]:
    """Return ``{"token", "expires_at"}`` for ``username``.

    Raises ``ChatbotTokenError`` when no signing key or audience is set.
    """
    audience = config.get("MCP_JWT_AUDIENCE")
    if not audience:
        raise ChatbotTokenError("MCP_JWT_AUDIENCE is not configured")
    ttl = int(config.get("BUILTIN_CHATBOT_MCP_TOKEN_TTL", DEFAULT_TTL_SECONDS))
    ttl = max(60, min(ttl, MAX_TTL_SECONDS))
    if private_key := config.get("BUILTIN_CHATBOT_MCP_JWT_PRIVATE_KEY"):
        key, algorithm = private_key, "RS256"
    elif secret := config.get("MCP_JWT_SECRET"):
        key, algorithm = secret, "HS256"
    else:
        raise ChatbotTokenError("no MCP signing key is configured")
    claims: dict[str, Any] = {
        "sub": username,
        "preferred_username": username,
        "aud": audience,
        "iat": now,
        "nbf": now,
        "exp": now + ttl,
        "jti": uuid.uuid4().hex,
        "azp": "superset-builtin-chatbot",
    }
    if issuer := config.get("MCP_JWT_ISSUER"):
        if isinstance(issuer, str):
            claims["iss"] = issuer
    return {
        "token": jwt.encode(claims, key, algorithm=algorithm),
        "expires_at": now + ttl,
    }


class ChatbotRestApi(BaseSupersetApi):
    """``POST /api/v1/chatbot/mcp_token/``: a short-lived MCP token."""

    allow_browser_login = True
    resource_name = "chatbot"
    # Reuse the Canvas read permission for the prototype rather than adding a
    # new one; a real implementation would add its own permission.
    class_permission_name = "Canvas"
    method_permission_name = {"mcp_token": "read", "config": "read"}
    openapi_spec_tag = "Chatbot"

    @expose("/config/", methods=("GET",))
    @protect()
    @safe
    def config(self) -> Response:
        """The built-in chat's client settings.
        ---
        get:
          summary: The built-in chat's client settings
          responses:
            200:
              description: Provider, model and MCP route settings
            403:
              $ref: '#/components/responses/403'
        """
        if security_manager.is_guest_user():
            return self.response(403, message="Not available to guest users")
        return self.response(200, result=client_config(current_app.config))

    @expose("/mcp_token/", methods=("POST",))
    @protect()
    @safe
    def mcp_token(self) -> Response:
        """Mint a short-lived MCP token for the current user.
        ---
        post:
          summary: Mint a short-lived MCP token for the current user
          responses:
            200:
              description: The token and its expiry (epoch seconds)
            403:
              $ref: '#/components/responses/403'
            500:
              $ref: '#/components/responses/500'
        """
        if security_manager.is_guest_user():
            return self.response(403, message="Not available to guest users")
        user = getattr(g, "user", None)
        username = getattr(user, "username", None)
        if not username:
            return self.response(403, message="No user")
        try:
            payload = build_mcp_token(username, current_app.config, int(time.time()))
        except ChatbotTokenError as ex:
            return self.response(500, message=str(ex))
        return self.response(200, **payload)
