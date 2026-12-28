import asyncio
import json
import logging

from fastapi import APIRouter, BackgroundTasks, Request, Response, status
from fastapi.responses import StreamingResponse

from Backend.app.api.deps import CurrentUser
from Backend.app.core.client_ip import client_ip
from Backend.app.core.config import settings
from Backend.app.core.errors import AppError, UNEXPECTED_ERROR
from Backend.app.core.rate_limit import limiter
from Backend.app.schemas.chat import ChatReply, ChatRequest, ChatThread
from Backend.app.services.chat_service import ChatService
from Backend.app.services.rag.indexer import index_document
from Backend.app.services.usage_service import Action, charge

router = APIRouter(prefix="/contracts/{contract_id}/chat", tags=["chat"])
logger = logging.getLogger(__name__)


@router.get("", response_model=ChatThread)
async def get_chat(contract_id: str, user: CurrentUser, background: BackgroundTasks):
    """The conversation so far, and whether the document is ready for chat.

    Documents uploaded before chat existed are indexed on first visit.
    """
    service = ChatService()
    if await service.needs_index(contract_id, user.user_id):
        background.add_task(index_document, contract_id, user.user_id)
    return await service.thread(contract_id, user.user_id)


@router.post("", response_model=ChatReply)
@limiter.limit(settings.http.chat_rate_limit)
async def ask(
    request: Request, response: Response, contract_id: str, payload: ChatRequest, user: CurrentUser
):
    """Ask a question about the document. The answer cites passages as [P#].

    ``request`` and ``response`` are required by the rate limiter, which writes
    the X-RateLimit headers onto ``response``.
    """
    async with charge(client_ip(request), Action.CHAT):
        return await ChatService().ask(contract_id, user.user_id, payload.message.strip())


def _sse(event: str, payload: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


@router.post("/stream")
@limiter.limit(settings.http.chat_rate_limit)
async def ask_stream(
    request: Request,
    response: Response,
    contract_id: str,
    payload: ChatRequest,
    user: CurrentUser,
):
    """Stream a grounded chat answer as SSE and persist it when it completes."""
    service = ChatService()
    await service.ensure_ready(contract_id, user.user_id)

    charge_scope = charge(client_ip(request), Action.CHAT)
    await charge_scope.__aenter__()

    async def events():
        closed = False
        try:
            async for item in service.ask_stream(
                contract_id, user.user_id, payload.message.strip()
            ):
                yield _sse(item["type"], item)
        except AppError as exc:
            await charge_scope.__aexit__(type(exc), exc, exc.__traceback__)
            closed = True
            yield _sse("error", {"detail": exc.public_detail or exc.detail})
        except asyncio.CancelledError as exc:
            await charge_scope.__aexit__(type(exc), exc, exc.__traceback__)
            closed = True
            raise
        except Exception as exc:  # noqa: BLE001 - the response is already streaming
            await charge_scope.__aexit__(type(exc), exc, exc.__traceback__)
            closed = True
            logger.exception("Streaming chat failed for contract %s.", contract_id)
            yield _sse("error", {"detail": UNEXPECTED_ERROR})
        else:
            await charge_scope.__aexit__(None, None, None)
            closed = True
        finally:
            if not closed:
                await charge_scope.__aexit__(None, None, None)

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.delete("", status_code=status.HTTP_204_NO_CONTENT)
async def clear_chat(contract_id: str, user: CurrentUser) -> None:
    await ChatService().clear(contract_id, user.user_id)


@router.post("/reindex", status_code=status.HTTP_202_ACCEPTED, response_model=ChatThread)
async def reindex(contract_id: str, user: CurrentUser, background: BackgroundTasks):
    """Rebuild the document's search index, e.g. after a failure."""
    service = ChatService()
    thread = await service.thread(contract_id, user.user_id)
    background.add_task(index_document, contract_id, user.user_id)
    return thread
