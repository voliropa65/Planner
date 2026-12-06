// Answers /ask questions in the Telegram bot with Claude. The key comes only from the ANTHROPIC_API_KEY
// environment variable (set in Vercel → Settings → Environment Variables), never from the repository.
import Anthropic from '@anthropic-ai/sdk';

export const DAILY_LIMIT = 30; // questions per chat per day, to keep the bill predictable
const MODEL = 'claude-opus-5-5';
const SYSTEM = `Ты — помощник в Telegram-боте приложения «Планер». Отвечай по-русски, коротко и дружелюбно, обычным текстом без Markdown (без звёздочек, решёток и таблиц): Telegram показывает их как есть.

Что умеет «Планер» (сайт и бот работают с одними и теми же данными):
- задачи на день, неделю и месяц, разделённые на «Работа» и «Личное»; календарь;
- цели на неделю, месяц и год с прогрессом;
- финансы: доходы, расходы по категориям, ежемесячные платежи, которые вносятся сами;
- вход по логину и паролю, у каждого пользователя свои данные.

Как пользоваться ботом:
- написать задачу обычным текстом (например «завтра купить продукты») — бот поймёт дату и спросит «Личное» или «Работа»; несколько задач можно писать с новой строки;
- кнопки «Сегодня», «Завтра», «Неделя», «Календарь» показывают задачи; нажатие на задачу отмечает её выполненной;
- /ask и вопрос — спросить тебя.

Ниже в сообщении пользователя есть его задачи на сегодня, завтра и эту неделю. Используй их, когда вопрос про его дела: подскажи, что важнее, как распределить, что уже сделано. Сам ты задачи не добавляешь и не отмечаешь — если просят, объясни, как сделать это кнопками бота. Не выдумывай задачи, которых нет в списке. На вопросы о здоровье и лекарствах давай только общие советы и предлагай обратиться к врачу.`;

let client;
export const aiConfigured = () => !!process.env.ANTHROPIC_API_KEY;

// Returns the answer text; throws Anthropic.APIError subclasses on API failures.
export async function askClaude(question, context) {
  // Fits inside the 30 s function limit: one try of 22 s plus one quick retry at most.
  client ??= new Anthropic({ timeout: 22_000, maxRetries: 1 });
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 2000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default', // if a safety classifier declines, the API retries on a fallback model
    output_config: { effort: 'low' }, // chat answers: fast and cheap
    system: SYSTEM,
    messages: [{ role: 'user', content: `${context}\n\nВопрос: ${question}` }],
  });
  if (response.stop_reason === 'refusal') return 'Извините, на этот вопрос я ответить не могу.';
  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  return text || 'Не получилось сформулировать ответ. Попробуйте спросить иначе.';
}

export function describeError(e) {
  if (e instanceof Anthropic.AuthenticationError) return 'ключ ANTHROPIC_API_KEY не подходит — проверьте его в настройках Vercel';
  if (e instanceof Anthropic.PermissionDeniedError) return 'у ключа нет доступа — проверьте аккаунт на console.anthropic.com';
  if (e instanceof Anthropic.RateLimitError) return 'слишком много запросов, попробуйте через минуту';
  if (e instanceof Anthropic.BadRequestError) return 'запрос не принят — возможно, на счёте Anthropic закончились деньги (console.anthropic.com → Billing)';
  if (e instanceof Anthropic.APIConnectionTimeoutError) return 'ИИ слишком долго думал, спросите ещё раз';
  if (e instanceof Anthropic.APIError) return `ошибка сервиса ИИ (${e.status ?? 'нет связи'}), попробуйте позже`;
  return 'внутренняя ошибка';
}
