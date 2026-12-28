import { useCallback, useEffect, useRef, useState } from 'react'

import { api } from '../api/client'
import { CHAT_INDEX_POLL_MS } from '../lib/constants'

const PREPARING = new Set(['not_indexed', 'indexing'])

/**
 * The chat thread for one document.
 *
 * Right after upload the document is still being indexed, so the thread is
 * polled until it is ready. Sending is optimistic: the question appears at
 * once and is swapped for the stored copy when the answer arrives.
 */
export function useChat(contractId) {
  const [thread, setThread] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState(null)
  const abortRef = useRef(null)
  const streamAbortRef = useRef(null)
  const sendingRef = useRef(false)

  const load = useCallback(
    async ({ silent = false } = {}) => {
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      if (!silent) setLoading(true)

      try {
        const data = await api.getChat(contractId, controller.signal)
        if (controller.signal.aborted) return
        // Keep any optimistic message that is still waiting for its answer.
        setThread((current) => ({
          ...data,
          messages: [...data.messages, ...(current?.messages ?? []).filter((m) => m.pending)],
        }))
        setError(null)
      } catch (requestError) {
        if (requestError?.name !== 'AbortError' && !controller.signal.aborted) setError(requestError)
      } finally {
        if (!controller.signal.aborted && !silent) setLoading(false)
      }
    },
    [contractId],
  )

  useEffect(() => {
    streamAbortRef.current?.abort()
    sendingRef.current = false
    setSending(false)
    setSendError(null)
    setThread(null)
    load()
    return () => {
      abortRef.current?.abort()
      streamAbortRef.current?.abort()
    }
  }, [load])

  const indexStatus = thread?.index_status ?? null

  useEffect(() => {
    if (!PREPARING.has(indexStatus)) return undefined
    const timer = setInterval(() => load({ silent: true }), CHAT_INDEX_POLL_MS)
    return () => clearInterval(timer)
  }, [indexStatus, load])

  const send = useCallback(
    async (text) => {
      const message = text.trim()
      if (!message || sendingRef.current) return false

      const pendingId = `pending-${Date.now()}`
      const pendingAnswerId = `${pendingId}-answer`
      const optimistic = [
        {
          message_id: pendingId,
          role: 'user',
          content: message,
          citations: [],
          pending: true,
        },
        {
          message_id: pendingAnswerId,
          role: 'assistant',
          content: '',
          citations: [],
          pending: true,
          streaming: true,
        },
      ]
      const controller = new AbortController()
      streamAbortRef.current = controller
      sendingRef.current = true
      setThread((current) => ({ ...current, messages: [...(current?.messages ?? []), ...optimistic] }))
      setSending(true)
      setSendError(null)

      try {
        const reply = await api.streamChat(contractId, message, {
          signal: controller.signal,
          onToken: (token) => {
            setThread((current) => ({
              ...current,
              messages: current.messages.map((item) =>
                item.message_id === pendingAnswerId
                  ? { ...item, content: item.content + token }
                  : item,
              ),
            }))
          },
        })
        setThread((current) => ({
          ...current,
          messages: [
            ...current.messages.filter(
              (item) => item.message_id !== pendingId && item.message_id !== pendingAnswerId,
            ),
            reply.question,
            reply.answer,
          ],
        }))
        return true
      } catch (requestError) {
        setThread((current) => ({
          ...current,
          messages: current.messages.filter(
            (item) => item.message_id !== pendingId && item.message_id !== pendingAnswerId,
          ),
        }))
        if (requestError?.name !== 'AbortError') setSendError(requestError)
        return false
      } finally {
        streamAbortRef.current = null
        sendingRef.current = false
        setSending(false)
      }
    },
    [contractId],
  )

  const clear = useCallback(async () => {
    await api.clearChat(contractId)
    setThread((current) => ({ ...current, messages: [] }))
  }, [contractId])

  const reindex = useCallback(async () => {
    await api.reindexChat(contractId)
    setThread((current) => ({ ...current, index_status: 'indexing', index_error: null }))
  }, [contractId])

  return {
    messages: thread?.messages ?? [],
    indexStatus,
    indexError: thread?.index_error ?? null,
    loading,
    error,
    reload: load,
    send,
    sending,
    streamStarted: Boolean(
      thread?.messages.some((message) => message.streaming && message.content.length > 0),
    ),
    sendError,
    clear,
    reindex,
  }
}
