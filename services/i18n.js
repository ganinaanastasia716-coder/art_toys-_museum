// Server + client English -> Russian translation dictionary for public ART TOYS MUSEUM pages.
// Keeps the Keeper/admin panel (already in Russian) and database records untouched.

// Visitor Hall A, B, C mapping for public view (admin keeps original names)
const HALL_LETTERS = ['Hall A', 'Hall B', 'Hall C', 'Hall D', 'Hall E', 'Hall F', 'Hall G', 'Hall H', 'Hall I', 'Hall J', 'Hall K', 'Hall L', 'Hall M', 'Hall N'];
const HALL_LETTERS_RU = ['Зал A', 'Зал B', 'Зал C', 'Зал D', 'Зал E', 'Зал F', 'Зал G', 'Зал H', 'Зал I', 'Зал J', 'Зал K', 'Зал L', 'Зал M', 'Зал N'];

export function getVisitorHallName(originalHallName, index = 0, lang = 'en') {
  const idx = Math.max(0, parseInt(index, 10) || 0);
  if (lang === 'ru') {
    if (idx < HALL_LETTERS_RU.length) return HALL_LETTERS_RU[idx];
    return `Зал ${String.fromCharCode(65 + (idx % 26))}`;
  }
  if (idx < HALL_LETTERS.length) return HALL_LETTERS[idx];
  return `Hall ${String.fromCharCode(65 + (idx % 26))}`;
}

export const RU_EXACT = {
  // Meta & Titles
  'ART TOYS MUSEUM · Contemporary Designer Vinyl & Art Sculptures': 'ART TOYS MUSEUM · Современный дизайнерский винил и арт-скульптуры',
  'ART TOYS MUSEUM · Home': 'ART TOYS MUSEUM · Главная',
  'Collection Catalog & Search — ART TOYS MUSEUM': 'Каталог и поиск коллекции — ART TOYS MUSEUM',
  'Museum Gallery Map · ART TOYS MUSEUM': 'Карта залов музея · ART TOYS MUSEUM',
  'Exhibit Not Found · ART TOYS MUSEUM': 'Экспонат не найден · ART TOYS MUSEUM',
  'Museum Exhibit Label — ART TOYS MUSEUM': 'Музейная этикетка экспоната — ART TOYS MUSEUM',
  'Digital collectible designer toy museum catalog with visual scanner, research dossier, and exhibit management.': 'Цифровой каталог музея коллекционных дизайнерских игрушек с визуальным сканером, исследовательским досье и управлением экспонатами.',

  // Navigation & Footer
  'Home': 'Главная',
  'Collection': 'Коллекция',
  'About': 'О музее',
  'Exhibitions': 'Выставки',
  'Tours': 'Экскурсии',
  'Map': 'Карта',
  'Scanner': 'Сканер',
  'Keeper': 'Хранитель',
  'Sections': 'Разделы',
  'Language': 'Язык',
  'Switch language': 'Переключить язык',
  'Museum of contemporary designer toys & art sculptures': 'Музей современных дизайнерских игрушек и арт-скульптур',
  'Phuket · Moscow · Saint Petersburg': 'Пхукет · Москва · Санкт-Петербург',

  // Home Hero
  'Museum of contemporary': 'Музей современных',
  'designer toys & art sculptures': 'дизайнерских игрушек и арт-скульптур',
  'Explore Collection': 'В коллекцию',
  'ART TOYS MUSEUM gallery: five exhibits on pedestals': 'Зал ART TOYS MUSEUM: пять экспонатов на пьедесталах',

  // Home Intro & Search
  '“A toy is the tangible memory of an era: within it, the history of culture, design, and human feeling is preserved more sincerely and enduringly than in any chronicle.”': '«Игрушка — это осязаемая память эпохи: в ней история культуры, дизайна и человеческих чувств сохраняется искреннее и долговечнее, чем в любой хронике.»',
  'ART TOYS MUSEUM Curatorial Manifesto · Living History of Art Vinyl': 'Кураторский манифест ART TOYS MUSEUM · Живая история арт-винила',
  'Exhibit Scanner': 'Сканер экспонатов',
  'Scan an exhibit': 'Сканировать экспонат',
  'Search by name, brand, or inventory number...': 'Поиск по названию, бренду или инвентарному номеру...',
  'Search the collection': 'Поиск по коллекции',
  'Search collection': 'Искать в коллекции',
  'Searching the collection…': 'Поиск по коллекции…',
  'No exhibits found': 'Экспонаты не найдены',
  'Show all results →': 'Показать все результаты →',

  // Home Brands & Video & Sections
  'Museum brands': 'Бренды музея',
  'Museum Brands': 'Бренды музея',
  'View all': 'Смотреть все',
  'View all →': 'Смотреть все →',
  'Watch film': 'Смотреть фильм',
  'About the Museum': 'О музее',
  'From a First Figurine to 15 000+ Exhibits: The Story of ART TOYS MUSEUM': 'От первой фигурки до 15 000+ экспонатов: история ART TOYS MUSEUM',
  'From a First Figurine to 15\u00a0000+ Exhibits: The Story of ART TOYS MUSEUM': 'От первой фигурки до 15\u00a0000+ экспонатов: история ART TOYS MUSEUM',
  'ART TOYS MUSEUM is one of the largest collections of designer and art toys, founded by producer, co-creator of Kikoriki, and Riki Group founder Ilya Popov. Over a quarter of a century, a private passion evolved into a systematic museum archive of more than 15,000 objects — from late-1990s urban vinyl pioneers to rare gallery sculptures and one-of-a-kind artist editions.': 'ART TOYS MUSEUM — одна из крупнейших коллекций дизайнерских и арт-игрушек, основанная продюсером, соавтором «Смешариков» и основателем ГК «Рики» Ильёй Поповым. За четверть века личное увлечение выросло в системный музейный архив из более чем 15 000 объектов — от пионеров urban vinyl конца 1990-х до редких галерейных скульптур и уникальных авторских изданий.',
  'Acquisition of a wooden figurine by Hong Kong artist Michael Lau, pioneer of urban vinyl': 'Приобретение деревянной фигурки гонконгского художника Майкла Лау — пионера urban vinyl',
  'Super Toys exhibition at Arts Square Gallery in Saint Petersburg': 'Выставка Super Toys в Arts Square Gallery в Санкт-Петербурге',
  '“Super Toys: Art Inside” at Moscow’s Kristall Cultural Center: over 1,000 m² and 2,000+ works from the archive': '«Супер Игрушки: Искусство внутри» в московском КЦ «Кристалл»: более 1 000 м² и 2 000+ работ из архива',
  'Read full story': 'Читать полную историю',
  'How It All Began: 2001': 'Как всё начиналось: 2001',
  'The collection began with the purchase of a wooden figurine by Hong Kong artist Michael Lau, widely regarded as the pioneer of urban vinyl. In the late 1990s, he translated the language of street culture, graffiti, and skateboarding into collectible figures, turning the toy into an independent statement of contemporary art.': 'Коллекция началась с покупки деревянной фигурки гонконгского художника Майкла Лау, которого считают пионером urban vinyl. В конце 1990-х он перевёл язык уличной культуры, граффити и скейтбординга в форму коллекционных фигурок, превратив игрушку в самостоятельное высказывание современного искусства.',
  'That acquisition set the direction for the entire archive. From its earliest years, it was built not as a random assortment of trophies, but as a living chronicle of the industry — an exploration of how the art toy phenomenon emerged and evolved across Asia, Europe, and the Americas.': 'Это приобретение задало вектор всему собранию. С первых лет оно формировалось не как случайный набор трофеев, а как живая хроника индустрии — исследование того, как феномен арт-игрушки возник и развивался в Азии, Европе и Америке.',
  'Inside the Archive': 'Внутри архива',
  'Today, the collection spans the defining names, movements, and eras of the global designer toy world:': 'Сегодня коллекция охватывает ключевые имена, направления и эпохи мировой сцены дизайнерских игрушек:',
  'Icons of contemporary pop culture and the art market: works by KAWS, Takashi Murakami, Michael Lau, Ron English, Hajime Sorayama, Banksy, and Kasing Lung.': 'Иконы современной поп-культуры и арт-рынка: работы KAWS, Такаси Мураками, Майкла Лау, Рона Инглиша, Хадзимэ Сораямы, Бэнкси и Касинга Лунга.',
  'Cult series and landmark releases: rare BE@RBRICK editions (including Daft Punk releases), figures from the Gardener series, and artist reinterpretations of Moominvalley characters and Astro Boy.': 'Культовые серии и знаковые релизы: редкие издания BE@RBRICK (включая релизы Daft Punk), фигурки серии Gardener и авторские интерпретации персонажей Муми-дола и Astro Boy.',
  'One-of-a-kind pieces and independent studios: studio prototypes, unique customs — such as a one-off Munny figure by Horrible Adorables — as well as projects by independent artists and studios including Solutions and YARMS Studio.': 'Уникальные экземпляры и независимые студии: студийные прототипы, единичные кастомы — например, уникальная фигурка Munny от Horrible Adorables — а также проекты независимых художников и студий Solutions и YARMS Studio.',
  'From Open Storage to Major Exhibitions': 'От открытого хранения к большим выставкам',
  'For many years, the collection grew as a private research archive: part of it was accessible as open storage inside the Riki animation studios in Saint Petersburg, alongside a dedicated library covering the art toy industry.': 'Много лет коллекция росла как частный исследовательский архив: её часть была доступна в формате открытого хранения на анимационных студиях «Рики» в Санкт-Петербурге вместе с профильной библиотекой об индустрии арт-игрушек.',
  'In 2024, the collection opened widely to the public for the first time: at the Super Toys exhibition in Saint Petersburg’s Arts Square Gallery, pieces from the archive entered into dialogue with works by contemporary artists.': 'В 2024 году коллекция впервые широко открылась для публики: на выставке Super Toys в петербургской Arts Square Gallery работы из архива вступили в диалог с произведениями современных художников.',
  'The next milestone was “Super Toys: Art Inside” at Moscow’s Kristall Cultural Center (2025–2026) — an exhibition spanning more than 1,000 m² and bringing together over 2,000 works from the archive alongside painting, graphics, and sculpture.': 'Следующим этапом стала выставка «Супер Игрушки: Искусство внутри» в московском КЦ «Кристалл» (2025–2026) — экспозиция площадью более 1 000 м², объединившая свыше 2 000 работ из архива вместе с живописью, графикой и скульптурой.',
  'More Than a Collection': 'Больше чем коллекция',
  'A full cultural ecosystem has grown around the archive — from research documentation to digital initiatives (including RToys / ArToys and ChikoRoko) that introduce new audiences to collecting culture.': 'Вокруг архива выросла целая культурная экосистема — от исследовательской документации до цифровых инициатив (включая RToys / ArToys и ChikoRoko), знакомящих новую аудиторию с культурой коллекционирования.',
  'Today, ART TOYS MUSEUM preserves and shares the story of a movement where the boundaries between pop culture, design, and contemporary art dissolve.': 'Сегодня ART TOYS MUSEUM сохраняет и рассказывает историю движения, в котором стираются границы между поп-культурой, дизайном и современным искусством.',

  'New Arrivals': 'Новые поступления',
  'Private Tours': 'Частные экскурсии',
  'Book a Private Tour': 'Записаться на частную экскурсию',
  'The collection is open to enthusiasts by appointment. We host private curated tours across three cities.': 'Коллекция открыта для ценителей по предварительной записи. Мы проводим частные кураторские экскурсии в трёх городах.',
  'Phuket': 'Пхукет',
  'Moscow': 'Москва',
  'Saint Petersburg': 'Санкт-Петербург',
  'The museum’s main residence featuring permanent galleries and themed rooms.': 'Главная резиденция музея с постоянными залами и тематическими комнатами.',
  'Exhibition depository and private previews of new art vinyl releases.': 'Выставочный депозитарий и закрытые показы новых релизов арт-винила.',
  'Chamber gallery space showcasing rare and archival editions.': 'Камерное галерейное пространство с редкими и архивными изданиями.',
  'Past': 'Прошла',
  'On View': 'Идёт сейчас',
  'Upcoming': 'Скоро',

  // Tour Modal
  'Private Tour Request': 'Заявка на частную экскурсию',
  'Your name or organizer name': 'Ваше имя или имя организатора',
  'Phone number, Telegram, or Email': 'Телефон, Telegram или Email',
  'Preferred museum location': 'Выберите площадку музея',
  'Select a city...': 'Выберите город...',
  'Phuket, Thailand — Main Residence': 'Пхукет, Таиланд — Главная резиденция',
  'Moscow — Exhibition Depository': 'Москва — Выставочный депозитарий',
  'Saint Petersburg — Chamber Space': 'Санкт-Петербург — Камерное пространство',
  'Preferred visit date': 'Желаемая дата визита',
  'Number of guests & notes (optional)': 'Количество гостей и пожелания (необязательно)',
  'Submit Private Tour Request': 'Отправить заявку на экскурсию',
  'Request Received!': 'Заявка принята!',
  'Thank you! Our museum curator will contact you shortly to confirm the exact time and details of your private visit.': 'Спасибо! Наш куратор скоро свяжется с вами, чтобы подтвердить точное время и детали частного визита.',
  'Close': 'Закрыть',

  // Collection Catalog
  'PERMANENT COLLECTION · ARCHIVE': 'ПОСТОЯННАЯ КОЛЛЕКЦИЯ · АРХИВ',
  'Museum Collection': 'Коллекция музея',
  'Search and filter the permanent archive of designer vinyl, art sculptures, and rare editions.': 'Поиск и фильтрация по постоянному архиву дизайнерского винила, арт-скульптур и редких изданий.',
  'exhibits in archive': 'экспонатов в архиве',
  'Exhibits in collection': 'Экспонатов в коллекции',
  'Active brands': 'Активных брендов',
  'Archive Registry': 'Реестр архива',
  'Search Archive': 'Поиск по архиву',
  'Brand / Maker': 'Бренд / Производитель',
  'All brands': 'Все бренды',
  'Gallery Hall': 'Зал / Галерея',
  'All halls': 'Все залы',
  'Exhibit Name': 'Название экспоната',
  'All names': 'Все названия',
  'Size / Format': 'Размер / Формат',
  'All sizes': 'Все размеры',
  'Sort By': 'Сортировка',
  'Recently Added': 'Недавно добавленные',
  'Name (A–Z)': 'Название (А–Я)',
  'Brand': 'Бренд',
  'Release Year': 'Год выпуска',
  'Inventory Number': 'Инвентарный номер',
  'Active filters:': 'Активные фильтры:',
  'Reset all filters': 'Сбросить все фильтры',
  'Searching and filtering exhibits…': 'Поиск и фильтрация экспонатов…',
  'Generate QR Code': 'Создать QR-код',
  'Details →': 'Подробнее →',
  'Details': 'Подробнее',
  'Designer Toy': 'Дизайнерская игрушка',
  'Untitled': 'Без названия',
  'Unknown brand': 'Неизвестный бренд',
  'Size not specified': 'Размер не указан',
  'Depository': 'Депозитарий',
  'No exhibits match your filters': 'По вашим фильтрам экспонаты не найдены',
  'No exhibits in the registry match your current search criteria. Try broadening your filters or clearing the search query.': 'В реестре нет экспонатов, соответствующих текущим параметрам поиска. Попробуйте расширить фильтры или очистить запрос.',
  'Reset filters': 'Сбросить фильтры',
  'No exhibits yet. Add photos through the Keeper panel.': 'Экспонатов пока нет. Добавьте фотографии через панель Хранителя.',
  '« Prev': '« Назад',
  'Next »': 'Далее »',

  // Map
  'All museum halls': 'Все залы музея',
  'Go to hall:': 'Перейти в зал:',
  'In hall:': 'В зале:',
  'exhibits in hall': 'экспонатов в зале',
  'EXHIBIT PHOTO': 'ФОТО ЭКСПОНАТА',
  'View Details': 'Открыть карточку',
  'No exhibits are currently placed in this hall': 'В этом зале сейчас нет размещённых экспонатов',
  'This exhibition space is prepared for upcoming installations. Exhibits are assigned by the museum curator.': 'Это экспозиционное пространство подготовлено для будущих инсталляций. Экспонаты размещаются куратором музея.',
  'Halls:': 'Залы:',
  'LOCATIONS · PHUKET · MOSCOW · SAINT PETERSBURG': 'ПЛОЩАДКИ · ПХУКЕТ · МОСКВА · САНКТ-ПЕТЕРБУРГ',
  'Museum Gallery Map': 'Карта залов музея',
  'Exhibition spaces and private depositories housing our permanent collection.': 'Экспозиционные пространства и закрытые депозитарии нашей постоянной коллекции.',
  'spaces': 'пространств',
  'Exhibition': 'Экспозиция',
  'Rotation': 'Ротация',
  'Empty hall': 'Зал свободен',
  'Explore hall': 'Открыть зал',
  'Explore': 'Открыть',
  'Temporarily on Loan (Off-Site)': 'Временно на выездной выставке',
  'These exhibits are currently traveling for external exhibitions and are not occupying space in museum halls.': 'Эти экспонаты временно участвуют во внешних выставках и не занимают место в залах музея.',
  'ON LOAN': 'НА ВЫЕЗДЕ',
  'Venue:': 'Площадка:',
  'Reason:': 'Причина:',
  'Thailand, Phuket': 'Таиланд, Пхукет',
  'Russia, Moscow': 'Россия, Москва',
  'Russia, Saint Petersburg': 'Россия, Санкт-Петербург',

  // 404
  'ERROR 404 · ARCHIVE': 'ОШИБКА 404 · АРХИВ',
  'Exhibit Not Found': 'Экспонат не найден',
  'The requested record is not in the museum archive or has been moved by the curator.': 'Запрошенная запись отсутствует в музейном архиве или была перемещена куратором.',
  'Back to Home': 'На главную',

  // QR Modal & Label
  'ARCHIVE QR PASSPORT': 'АРХИВНЫЙ QR-ПАСПОРТ',
  'Exhibit QR Code': 'QR-код экспоната',
  'Generating QR code...': 'Создание QR-кода...',
  'Scan with your smartphone camera to open the exhibit page': 'Наведите камеру смартфона, чтобы открыть страницу экспоната',
  'Direct exhibit link:': 'Прямая ссылка на экспонат:',
  'Copy': 'Копировать',
  '✓ Copied': '✓ Скопировано',
  'Copied!': 'Скопировано!',
  'Link copied to clipboard!': 'Ссылка скопирована в буфер обмена!',
  'Download PNG': 'Скачать PNG',
  'Print Label': 'Печать этикетки',
  'Open Exhibit Page →': 'Открыть страницу экспоната →',
  'Exhibit Page': 'Страница экспоната',
  'DESIGNER VINYL & ART TOY ARCHIVE': 'АРХИВ ДИЗАЙНЕРСКОГО ВИНИЛА И АРТ-ИГРУШЕК',
  '◎ Scan with your phone camera to inspect': '◎ Наведите камеру телефона для осмотра',
  'Location': 'Расположение',
  'Hall / Gallery': 'Зал / Галерея',
  'Display Case / Slot': 'Витрина / Ячейка',
  'Main Exhibition': 'Основная экспозиция',
  'ART TOYS MUSEUM ARCHIVE': 'АРХИВ ART TOYS MUSEUM',

  // Toy Passport
  'Save': 'Сохранить',
  'Saved': 'Сохранено',
  'Save to personal collection': 'Сохранить в личную коллекцию',
  'Print Passport': 'Печать паспорта',
  'Print exhibit passport': 'Распечатать паспорт экспоната',
  'Photo Archive': 'Фотоархив',
  'Gallery light:': 'Свет витрины:',
  'Ambient': 'Мягкий',
  'Neon': 'Неон',
  'Gold': 'Золотой',
  'Photo archive in progress': 'Фотоархив пополняется',
  'Drag to rotate 360° · Scroll to zoom': 'Потяните для вращения 360° · Колёсико для зума',
  'Reset': 'Сброс',
  'Zoom': 'Зум',
  'Vinyl finish:': 'Фактура винила:',
  'Chrome': 'Хром',
  'Matte': 'Матовый',
  'Cyber Neon': 'Кибер-неон',
  'Mold Seams': 'Швы формы',
  'Engraving': 'Гравировка',
  'Overview': 'Общий вид',
  'Spin': 'Вращать',
  'OFFICIAL ARCHIVE SPECIMEN': 'ОФИЦИАЛЬНЫЙ ЭКЗЕМПЛЯР АРХИВА',
  'DIGITAL TAG': 'ЦИФРОВАЯ БИРКА',
  'Find similar with scanner ↗': 'Найти похожие сканером ↗',
  'DESIGNER TOY MUSEUM REGISTRY': 'РЕЕСТР МУЗЕЯ ДИЗАЙНЕРСКОЙ ИГРУШКИ',
  'Temporarily on loan for an external exhibition': 'Временно на выездной выставке',
  '✓ On view in the permanent collection': '✓ В постоянной экспозиции',
  'Permanent Exhibition': 'Постоянная экспозиция',
  'Rarity:': 'Редкость:',
  'Condition:': 'Состояние:',
  'Size:': 'Размер:',
  '3D model (GLB) available': 'Доступна 3D-модель (GLB)',
  'Curatorial Note & Provenance': 'Кураторское описание и провенанс',
  'Curator Audio Guide': 'Аудиогид куратора',
  'Tap to listen to the exhibit’s story': 'Нажмите, чтобы прослушать историю экспоната',
  'Playing curator audio guide…': 'Воспроизведение аудиогида куратора…',
  'The curatorial essay for this piece is currently being prepared by our research team. This exhibit has been attributed and entered into the permanent ART TOYS MUSEUM archive.': 'Кураторская статья для этого предмета готовится нашей исследовательской группой. Экспонат атрибутирован и внесён в постоянный архив ART TOYS MUSEUM.',
  'Specifications': 'Характеристики',
  'Artist / Designer': 'Художник / Дизайнер',
  'Brand / Manufacturer': 'Бренд / Производитель',
  'Material': 'Материал',
  'Country of Origin': 'Страна происхождения',
  'Height / Scale': 'Высота / Масштаб',
  'Exhibition Location': 'Расположение в экспозиции',
  'View hall on map ↗': 'Показать зал на карте ↗',
  'Gallery map ↗': 'Карта залов ↗',
  'Country & City': 'Страна и город',
  'Institution': 'Учреждение',
  'COLLECTION CONTEXT': 'КОНТЕКСТ КОЛЛЕКЦИИ',
  'Similar Exhibits from This Series or Brand': 'Похожие экспонаты этой серии или бренда',
  'ART TOYS MUSEUM · ARCHIVE REGISTRY': 'ART TOYS MUSEUM · РЕЕСТР АРХИВА',
  'Scan with any smartphone camera to open this exhibit’s passport page.': 'Наведите камеру любого смартфона, чтобы открыть паспорт этого экспоната.',
  'Print Museum Label': 'Печать музейной этикетки',

  // Scanner
  'Are you a museum keeper? Sign in to verify items against the archive and register new pieces.': 'Вы хранитель музея? Войдите, чтобы сверять предметы с архивом и регистрировать новые экспонаты.',
  'Keeper Sign In': 'Вход для хранителя',
  'VISUAL MATCHING AGAINST THE ARCHIVE': 'ВИЗУАЛЬНАЯ СВЕРКА С АРХИВОМ',
  'Point your camera, capture your screen, or upload a photo to match against the museum archive in real time.': 'Наведите камеру, сделайте снимок экрана или загрузите фото для моментального поиска по архиву музея.',
  'Scanner viewfinder ready': 'Видоискатель сканера готов',
  'Comparing silhouette against archive exhibits': 'Сравнение силуэта с экспонатами архива',
  'Point the camera at a figurine': 'Наведите камеру на фигурку',
  'File added': 'Файл добавлен',
  'Image centered in scanner · ready to recognize': 'Изображение по центру сканера · готово к распознаванию',
  'Replace': 'Заменить',
  'Choose File': 'Выбрать файл',
  'Take Photo': 'Сделать фото',
  'Capture Screen': 'Снимок экрана',
  'New Photo': 'Новое фото',
  'Match strictness:': 'Строгость совпадения:',
  'Match strictness from 10 to 100': 'Строгость совпадения от 10 до 100',
  'Min: 10% · Max: 100% · Step: 1%': 'Мин.: 10% · Макс.: 100% · Шаг: 1%',
  'Default threshold (60%) — balanced precision and recall for the archive': 'Порог по умолчанию (60%) — сбалансированная точность поиска по архиву',
  'Recognize Object': 'Распознать объект',
  'COLLECTION SEARCH RESULTS': 'РЕЗУЛЬТАТЫ ПОИСКА ПО КОЛЛЕКЦИИ',
  'Results': 'Результаты',
  'Scan Next': 'Сканировать следующий',
  'File ready. Adjust match strictness and click “Recognize Object”.': 'Файл готов. Настройте строгость совпадения и нажмите «Распознать объект».',
  'Observed visual traits': 'Замеченные визуальные признаки',
  'Markings & logos': 'Маркировки и логотипы',
  'Estimated attributes': 'Предполагаемые характеристики',
  'Could not determine from photo': 'Не удалось определить по фото',
  'Reference sources': 'Источники',
  'RESEARCH ATTRIBUTION': 'ИССЛЕДОВАТЕЛЬСКАЯ АТРИБУЦИЯ',
  'Artist': 'Художник',
  'No matches above 10% similarity were found in the museum collection.': 'В коллекции музея не найдено совпадений выше 10% сходства.',
  'Could not process the image. Please try a different angle.': 'Не удалось обработать изображение. Попробуйте другой ракурс.'
};

// Dynamic regex patterns applied when an exact dictionary match is not found
export const RU_PATTERN_DEFS = [
  ['^(\\d+)\\s+pcs\\.$', '$1 шт.'],
  ['^(\\d+)\\s+exhibits?$', '$1 экс.'],
  ['^All Halls\\s*\\((\\d+)\\)$', 'Все залы ($1)'],
  ['^Matches above threshold \\((\\d+)%\\):\\s*(\\d+)\\s*found$', 'Совпадения выше порога ($1%): найдено $2'],
  ['^Below threshold \\((\\d+)%\\):\\s*(\\d+)\\s*candidates$', 'Ниже порога ($1%): $2 кандидатов'],
  ['^Match cleared the selected threshold \\((\\d+)%\\)$', 'Совпадение прошло выбранный порог ($1%)'],
  ['^Found (\\d+) exhibit\\(s\\) exceeding (\\d+)% similarity\\.$', 'Найдено экспонатов выше $2% сходства: $1.'],
  ['^Possible candidates below threshold \\((\\d+)%\\)$', 'Возможные кандидаты ниже порога ($1%)'],
  ['^Exhibits scored between 10% and (\\d+)%\\. Lower the strictness slider to include them\\.$', 'Экспонаты с оценкой от 10% до $1%. Снизьте порог строгости, чтобы включить их.'],
  ['^✓ Matches above threshold \\((\\d+)%\\):$', '✓ Совпадения выше порога ($1%):'],
  ['^◈ Possible candidates below threshold \\((\\d+)%\\):$', '◈ Возможные кандидаты ниже порога ($1%):'],
  ['^match (\\d+)% \\(below threshold\\)$', 'совпадение $1% (ниже порога)'],
  ['^match (\\d+)% ✓$', 'совпадение $1% ✓'],
  ['^Exact model match “(.+)” \\(\\+55%\\)$', 'Точное совпадение модели «$1» (+55%)'],
  ['^Partial title match “(.+)” \\(\\+45%\\)$', 'Частичное совпадение наименования «$1» (+45%)'],
  ['^Keyword match “(.+)” \\(\\+25%\\)$', 'Совпадение ключевого слова «$1» (+25%)'],
  ['^Brand match: (.+) \\(\\+25%\\)$', 'Совпадение бренда: $1 (+25%)'],
  ['^Series match: (.+) \\(\\+15%\\)$', 'Совпадение серии: $1 (+15%)'],
  ['^Artist match: (.+) \\(\\+15%\\)$', 'Совпадение автора: $1 (+15%)'],
  ['^Silhouette & contour similarity \\(dHash\\): (\\d+)%$', 'Сходство силуэта и контуров (dHash): $1%'],
  ['^Color palette match \\(RGB\\): (\\d+)%$', 'Соответствие цветовой палитры (RGB): $1%']
];

const RU_REGEXES = RU_PATTERN_DEFS.map(([p, r]) => [new RegExp(p), r]);

function decodeEntitiesBasic(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, '\u00a0')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
}

function encodeEntitiesBasic(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;');
}

export function translateStringToRu(raw) {
  if (!raw || typeof raw !== 'string') return raw;
  const decoded = decodeEntitiesBasic(raw).replace(/\s+/g, ' ').trim();
  if (!decoded || !/[A-Za-z]/.test(decoded)) return raw;
  if (Object.prototype.hasOwnProperty.call(RU_EXACT, decoded)) {
    return RU_EXACT[decoded];
  }
  const normalizedSpace = decoded.replace(/\u00a0/g, ' ');
  if (Object.prototype.hasOwnProperty.call(RU_EXACT, normalizedSpace)) {
    return RU_EXACT[normalizedSpace];
  }
  for (const [re, repl] of RU_REGEXES) {
    if (re.test(normalizedSpace)) {
      return normalizedSpace.replace(re, repl);
    }
  }
  return raw;
}

// Safe server-side HTML translator for public pages when lang === 'ru'.
// Skips <script>, <style>, comments, and preserves leading/trailing whitespace & Russian text.
export function translateHtmlToRu(html) {
  if (!html || typeof html !== 'string') return html;

  // Preserve <script>, <style>, and HTML comments verbatim so JS/CSS/comments are never touched.
  const preserved = [];
  let work = html.replace(/(<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>)/gi, (match) => {
    const token = `\u0000PTM_SKIP_${preserved.length}\u0000`;
    preserved.push(match);
    return token;
  });

  // Translate common visible attributes: placeholder, title, aria-label, alt, meta description/og:description
  work = work.replace(/\b(placeholder|title|aria-label|alt)="([^"]+)"/gi, (full, attr, val) => {
    const tr = translateStringToRu(val);
    return tr === val ? full : `${attr}="${encodeEntitiesBasic(tr)}"`;
  });

  // Translate text nodes between tags
  work = work.replace(/>([^<>]+)</g, (full, text) => {
    if (!/[A-Za-z]/.test(text) || text.includes('\u0000PTM_SKIP_')) return full;
    const leadMatch = text.match(/^\s*/);
    const trailMatch = text.match(/\s*$/);
    const lead = leadMatch ? leadMatch[0] : '';
    const trail = trailMatch ? trailMatch[0] : '';
    const core = text.slice(lead.length, text.length - trail.length);
    const tr = translateStringToRu(core);
    if (tr === core) return full;
    return `>${lead}${tr}${trail}<`;
  });

  // Restore preserved blocks
  work = work.replace(/\u0000PTM_SKIP_(\d+)\u0000/g, (_, idx) => preserved[Number(idx)] || '');

  // Ensure <html lang="ru"> and inject lightweight client observer for dynamic JS UI (scanner, QR modal, suggestions)
  work = work.replace(/<html\s+lang="[^"]*"/i, '<html lang="ru"');
  if (!work.includes('/api/i18n/ru.js')) {
    work = work.replace('</body>', '<script src="/api/i18n/ru.js" defer></script></body>');
  }
  return work;
}

export function buildClientRuScript() {
  const payload = JSON.stringify({ exact: RU_EXACT, patterns: RU_PATTERN_DEFS });
  return `(function(){
  if (window.__PTM_I18N_LOADED__) return;
  window.__PTM_I18N_LOADED__ = true;
  var DATA = ${payload};
  var EXACT = DATA.exact || {};
  var PATTERNS = (DATA.patterns || []).map(function(p){ return [new RegExp(p[0]), p[1]]; });
  function tr(str){
    if (!str || typeof str !== 'string') return str;
    var key = str.replace(/\\s+/g, ' ').trim();
    if (!key || !/[A-Za-z]/.test(key)) return str;
    if (Object.prototype.hasOwnProperty.call(EXACT, key)) return EXACT[key];
    var ns = key.replace(/\\u00a0/g, ' ');
    if (Object.prototype.hasOwnProperty.call(EXACT, ns)) return EXACT[ns];
    for (var i = 0; i < PATTERNS.length; i++){
      if (PATTERNS[i][0].test(ns)) return ns.replace(PATTERNS[i][0], PATTERNS[i][1]);
    }
    return str;
  }
  window.ptmTranslate = tr;
  function translateNode(root){
    if (!root) return;
    if (root.nodeType === 3) {
      var p = root.parentElement;
      if (!p || p.tagName === 'SCRIPT' || p.tagName === 'STYLE' || p.tagName === 'TEXTAREA') return;
      var orig = root.nodeValue;
      var next = tr(orig);
      if (next !== orig) {
        var lead = (orig.match(/^\\s*/) || [''])[0];
        var trail = (orig.match(/\\s*$/) || [''])[0];
        root.nodeValue = lead + next + trail;
      }
      return;
    }
    if (root.nodeType !== 1) return;
    if (root.tagName === 'SCRIPT' || root.tagName === 'STYLE') return;
    ['placeholder','title','aria-label','alt'].forEach(function(attr){
      if (root.hasAttribute && root.hasAttribute(attr)) {
        var v = root.getAttribute(attr);
        var nv = tr(v);
        if (nv !== v) root.setAttribute(attr, nv);
      }
    });
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var n;
    while ((n = walker.nextNode())) {
      var pe = n.parentElement;
      if (!pe || pe.tagName === 'SCRIPT' || pe.tagName === 'STYLE' || pe.tagName === 'TEXTAREA') continue;
      var ov = n.nodeValue;
      var tv = tr(ov);
      if (tv !== ov) {
        var l = (ov.match(/^\\s*/) || [''])[0];
        var t = (ov.match(/\\s*$/) || [''])[0];
        n.nodeValue = l + tv + t;
      }
    }
  }
  var obs = new MutationObserver(function(muts){
    for (var i = 0; i < muts.length; i++) {
      var m = muts[i];
      if (m.type === 'characterData') {
        translateNode(m.target);
      } else if (m.addedNodes && m.addedNodes.length) {
        for (var j = 0; j < m.addedNodes.length; j++) translateNode(m.addedNodes[j]);
      }
    }
  });
  if (document.body) {
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  } else {
    document.addEventListener('DOMContentLoaded', function(){
      obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    });
  }
})();`;
}

export function resolveRequestLang(req) {
  const qLang = String(req.query?.lang || '').toLowerCase();
  if (qLang === 'ru' || qLang === 'en') return qLang;
  const cLang = String(req.cookies?.ptm_lang || '').toLowerCase();
  if (cLang === 'ru' || cLang === 'en') return cLang;
  return 'en';
}
