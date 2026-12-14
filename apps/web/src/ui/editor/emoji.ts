export type EmojiEntry = {shortName: string; text: string; words: string};

const table = `
smile 😄 улыбка радость|grinning 😀 улыбка|joy 😂 смех слёзы|rofl 🤣 хохот|slight_smile 🙂 улыбка|wink 😉 подмигивание|
blush 😊 смущение|heart_eyes 😍 влюблён|star_struck 🤩 восторг|thinking 🤔 думаю размышление|neutral_face 😐 нейтрально|
expressionless 😑 без эмоций|roll_eyes 🙄 закатить глаза|smirk 😏 ухмылка|relieved 😌 облегчение|sleeping 😴 сон спать|
sweat_smile 😅 неловко пот|confused 😕 непонятно|worried 😟 тревога|cry 😢 грусть слеза|sob 😭 плач|angry 😠 злость|
rage 😡 ярость|scream 😱 ужас|flushed 😳 смущение|exploding_head 🤯 взрыв мозга|nerd 🤓 ботаник|sunglasses 😎 круто|
partying_face 🥳 праздник|zany_face 🤪 дурачусь|shushing_face 🤫 тихо|face_with_monocle 🧐 изучаю|upside_down 🙃 наоборот|
innocent 😇 невинно|skull 💀 череп|ghost 👻 призрак|robot 🤖 робот бот|alien 👽 инопланетянин|poop 💩 какашка|
thumbsup 👍 нравится да ок|thumbsdown 👎 не нравится нет|ok_hand 👌 ок отлично|clap 👏 аплодисменты браво|wave 👋 привет|
raised_hands 🙌 ура|pray 🙏 спасибо пожалуйста|muscle 💪 сила|point_up ☝️ внимание|point_right 👉 вправо|point_left 👈 влево|
v ✌️ победа мир|crossed_fingers 🤞 удачи|handshake 🤝 договорились|writing_hand ✍️ пишу|eyes 👀 смотрю|brain 🧠 мозг|
heart ❤️ сердце любовь|orange_heart 🧡 сердце|yellow_heart 💛 сердце|green_heart 💚 сердце|blue_heart 💙 сердце|
purple_heart 💜 сердце|broken_heart 💔 разбитое сердце|fire 🔥 огонь горит|star ⭐ звезда|sparkles ✨ блеск|zap ⚡ молния|
boom 💥 взрыв|tada 🎉 ура праздник|confetti_ball 🎊 конфетти|gift 🎁 подарок|trophy 🏆 кубок победа|medal 🏅 медаль|
rocket 🚀 ракета запуск релиз|airplane ✈️ самолёт|car 🚗 машина|truck 🚚 грузовик доставка|ship 🚢 корабль|package 📦 посылка коробка|
house 🏠 дом|office 🏢 офис|warning ⚠️ внимание предупреждение|no_entry ⛔ запрещено|stop_sign 🛑 стоп|x ❌ нет ошибка|
white_check_mark ✅ готово сделано|heavy_check_mark ✔️ галочка|question ❓ вопрос|exclamation ❗ восклицание|bulb 💡 идея|
bug 🐛 баг ошибка|wrench 🔧 настройка ключ|hammer 🔨 молоток|gear ⚙️ шестерёнка настройки|lock 🔒 замок закрыто|
unlock 🔓 открыто|key 🔑 ключ|link 🔗 ссылка|paperclip 📎 скрепка вложение|pushpin 📌 кнопка закрепить|memo 📝 заметка|
calendar 📅 календарь дата|clock 🕒 часы время|hourglass ⌛ ожидание|stopwatch ⏱️ секундомер|chart_with_upwards_trend 📈 рост|
chart_with_downwards_trend 📉 падение|bar_chart 📊 график|clipboard 📋 буфер список|books 📚 книги|book 📖 книга|
email 📧 почта|envelope ✉️ письмо|phone 📞 телефон|computer 💻 компьютер ноутбук|keyboard ⌨️ клавиатура|desktop 🖥️ монитор|
mag 🔍 поиск|bell 🔔 колокольчик уведомление|loudspeaker 📢 объявление|moneybag 💰 деньги|credit_card 💳 карта оплата|
coffee ☕ кофе|tea 🍵 чай|pizza 🍕 пицца|cake 🍰 торт|beer 🍺 пиво|sun ☀️ солнце|cloud ☁️ облако|rainbow 🌈 радуга|
snowflake ❄️ снег|earth_africa 🌍 земля мир|seedling 🌱 росток|tree 🌳 дерево|cat 🐱 кот|dog 🐶 собака|unicorn 🦄 единорог|
turtle 🐢 черепаха медленно|snail 🐌 улитка|100 💯 сто процентов|new 🆕 новое|free 🆓 бесплатно|sos 🆘 помощь|
red_circle 🔴 красный|large_orange_circle 🟠 оранжевый|yellow_circle 🟡 жёлтый|green_circle 🟢 зелёный|large_blue_circle 🔵 синий|
arrow_up ⬆️ вверх|arrow_down ⬇️ вниз|arrow_right ➡️ вправо|arrow_left ⬅️ влево|recycle ♻️ повтор|hourglass_flowing_sand ⏳ ждём`;

export const emojis: EmojiEntry[] = table.split('|').map((row) => row.trim()).filter(Boolean).map((row) => {
  const [name, text, ...words] = row.split(/\s+/);
  return {shortName: ':' + name + ':', text: text!, words: [name, ...words].join(' ').replaceAll('_', ' ')};
});

export function findEmoji(query: string, limit = 40): EmojiEntry[] {
  const needle = query.trim().toLowerCase().replace(/^:|:$/g, '').replaceAll('_', ' ');
  if (!needle) return emojis.slice(0, limit);
  const starts = emojis.filter((entry) => entry.words.split(' ').some((word) => word.startsWith(needle)));
  const contains = emojis.filter((entry) => !starts.includes(entry) && entry.words.includes(needle));
  return [...starts, ...contains].slice(0, limit);
}
