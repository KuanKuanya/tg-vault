import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiActionError } from '../../services/apiActionError';
import resourceApi, { type PublishEvent, type ResourceCandidate } from '../../services/resourceApi';

const pollStates = new Set(['pending', 'processing', 'failed']);

export function retryable(event?: PublishEvent) {
    return event?.state === 'failed' || event?.state === 'dead';
}

export function usePublishOutbox(candidates: ResourceCandidate[]) {
    const { t } = useTranslation();
    const [events, setEvents] = useState(new Map<string, PublishEvent>());
    const [workerEnabled, setWorkerEnabled] = useState<boolean>();
    const [loadFailed, setLoadFailed] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [staleId, setStaleId] = useState<string>();
    const [feedback, setFeedback] = useState<{ id: string; error: boolean; text: string }>();

    useEffect(() => {
        if (submitting || !candidates.length) return;
        const controller = new AbortController();
        const ids = candidates.map(candidate => candidate.id);
        let timer: number | undefined;
        const refresh = async () => {
            try {
                const queue = await resourceApi.listPublishEvents(ids, controller.signal);
                if (controller.signal.aborted) return;
                setLoadFailed(false);
                setWorkerEnabled(queue.workerEnabled);
                setEvents(new Map(queue.items.map(event => [event.candidate_id, event])));
                if (queue.workerEnabled && queue.items.some(event => pollStates.has(event.state))) {
                    timer = window.setTimeout(refresh, 5000);
                }
            } catch {
                if (!controller.signal.aborted) setLoadFailed(true);
            }
        };
        void refresh();
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [candidates, submitting]);

    const publish = async (candidate: ResourceCandidate) => {
        if (candidate.status !== 'approved' || submitting) return;
        const { id } = candidate;
        const event = events.get(id);
        const retry = event && retryable(event) && event.id !== staleId;
        setSubmitting(true);
        setFeedback(undefined);
        try {
            const receipt = retry ? await resourceApi.retryPublish(event.id) : await resourceApi.enqueuePublish(id);
            setWorkerEnabled(receipt.workerEnabled);
            setEvents(current => new Map(current).set(id, receipt));
            if (receipt.state === 'pending') {
                const text = t(retry ? 'resourceReview.notices.publishRetried' : 'resourceReview.notices.publishCreated');
                setFeedback({ id, error: false, text });
            }
        } catch (cause) {
            const code = cause instanceof ApiActionError ? cause.code : undefined;
            if (code === 'STALE_EVENT') setStaleId(event?.id);
            const fallback = cause instanceof ApiActionError ? cause.message : t('resourceReview.errors.publish');
            const text = code ? t(`resourceReview.outbox.errors.${code}`, { defaultValue: fallback }) : fallback;
            setFeedback({ id, error: true, text });
        } finally {
            setSubmitting(false);
        }
    };

    return { events, workerEnabled, loadFailed, submitting, publish, feedback, staleId };
}
