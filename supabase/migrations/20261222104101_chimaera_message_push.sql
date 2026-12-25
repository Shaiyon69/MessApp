-- Chimaera's Android app has push now, so its new-format messages call the webhook again.
-- Deploy the send-message-push function first: it sends them to Chimaera phones only.
-- The older function would also push them to Messapp phones, which cannot read them.

drop trigger if exists messages_push_webhook on public.messages;
create trigger messages_push_webhook
after insert on public.messages
for each row
when (new.system is null)
execute function public.notify_message_push();
