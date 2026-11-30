<p align="center">
  <img src="./branding/kern3d-logo/final/kern3d-logo.svg" alt="Kern3D" width="420">
</p>

<p align="center">
  <strong>Параметрическая 3D САПР, которая работает прямо в браузере.</strong><br>
  От Genesis Tactical · на основе <a href="https://github.com/xiangechen/chili3d">Chili3D</a>
</p>

<p align="center">
  <a href="https://genesishpa.github.io/kern3d/"><strong>Открыть онлайн-версию</strong></a> ·
  <a href="https://genesistactical.net/kern3d/">Страница проекта</a> ·
  <a href="./docs/FAQ.md"><strong>FAQ: где что находится</strong></a> ·
  <a href="./docs/guide/README.md"><strong>Справка</strong></a> ·
  <a href="https://t.me/HPA_AirSoft_System_Development/71332">Группа в Telegram</a>
</p>

## Что это

Kern3D — бесплатная САПР для моделирования деталей: эскизы, параметрические тела, сборки и чертежи.
Геометрическое ядро OpenCascade (OCCT) скомпилировано в WebAssembly, поэтому все расчёты идут
на компьютере пользователя, а не на сервере. Ничего устанавливать не нужно.

Проекты хранятся в браузере (IndexedDB) на вашем компьютере. Чтобы перенести проект или сделать
резервную копию, сохраните его в файл.

## Что добавлено по сравнению с Chili3D

- Удобный интерфейс: рабочие пространства, вкладки инструментов, браузер модели слева,
  таймлайн снизу, ViewCube, круговое меню
- Настраиваемая панель инструментов: перетаскивание и закрепление команд
- Эскиз на грани с началом координат в точке клика (с привязкой к вершинам и центрам дуг)
- Фаска: равная, по двум расстояниям, по расстоянию и углу
- Резьба, инструменты анализа, чертежи
- Вспомогательная геометрия: оси, точки, касательные плоскости
- Сборки: компоненты и 7 типов сочленений с анимацией
- Примитивы, построенные на выбранной грани
- Бесплатные провайдеры для ИИ-помощника (Gemini, OpenRouter, Groq)
- Интерфейс на русском и английском языках

## Лазерная гравировка

Отдельное рабочее пространство «Лазер»: подготовка задания и работа со станком без сторонних программ.

- **Станки:** волоконные гальво-маркеры на плате JCZ (EzCAD 2, «Laser Mark Control Board») по USB
  и портальные станки на GRBL 1.1 по последовательному порту
- **Рисование:** линии, прямоугольники, эллипсы, многоугольники и звёзды, текст (шрифты Windows и
  однолинейные гравировальные, в том числе ГОСТ, текст по дуге), штрихкоды QR, DataMatrix,
  Code 128, EAN-13
- **Импорт:** SVG, PNG/JPG/BMP, проекты EzCAD (.ezd), контуры прямо из 3D-модели или листа чертежа
- **Обработка:** контур, заливка штриховкой, растр (полутон, дизеринг, порог); мощность, скорость,
  частота импульсов, проходы
- **Работа со станком:** красный луч по контуру или габариту, маркировка, пауза, стоп; превью
  траектории с оценкой времени и анимацией луча во время работы
- **Совместимость с EzCAD:** импорт настроек платы и сохранение задания в .ezd
- Программа для компьютера сама переключает драйвер платы JCZ между EzCAD и Kern3D (без Zadig)

## Программа для компьютера

Тот же Kern3D в собственном окне, работает без интернета. Файлы — на странице
[последнего релиза](https://github.com/GenesisHPA/kern3d/releases/latest):

| Система | Файл | Обновляется сама |
|---|---|---|
| Windows x64 | [`Kern3D-Setup.exe`](https://github.com/GenesisHPA/kern3d/releases/latest/download/Kern3D-Setup.exe) — установщик; `Kern3D-win-x64.zip` — без установки | установщик — да |
| Windows ARM64 | `Kern3D-Setup-arm64.exe`; `Kern3D-win-arm64.zip` | установщик — да |
| Linux x64 | [`Kern3D-x86_64.AppImage`](https://github.com/GenesisHPA/kern3d/releases/latest/download/Kern3D-x86_64.AppImage); `Kern3D-amd64.deb`; `Kern3D-x86_64.rpm`; `Kern3D-linux-x64.tar.gz` | AppImage — да |
| Linux ARM64 | `Kern3D-aarch64.AppImage`; `Kern3D-arm64.deb`; `Kern3D-aarch64.rpm`; `Kern3D-linux-arm64.tar.gz` | AppImage — да |
| macOS Apple Silicon (M1 и новее) | `Kern3D-mac-arm64.dmg`; `Kern3D-mac-arm64.zip` | нет |
| macOS Intel | `Kern3D-mac-x64.dmg`; `Kern3D-mac-x64.zip` | нет |

Сборки, которые не обновляются сами, сообщают о новой версии и открывают страницу загрузки.
Программа для macOS не подписана сертификатом Apple: при первом запуске откройте её через
правый клик → «Открыть» (на macOS 15 и новее: «Системные настройки» → «Конфиденциальность
и безопасность» → «Всё равно открыть») или выполните `xattr -cr /Applications/Kern3D.app`.
Подробно об установке, станках по USB в Linux и обновлениях —
[справка, раздел «Программа Kern3D для компьютера»](docs/guide/15-phone-and-desktop.md#10-программа-kern3d-для-компьютера).

## Журнал изменений

Изменения по версиям: [CHANGELOG.md](CHANGELOG.md). Он же показывается в программе (колонка «Что нового» на главной странице) и в описании релизов.

## Запуск из исходников

```bash
npm install
npm run dev      # http://localhost:8080
npm run build    # сборка в папку dist/
npm run test     # тесты
```

Правила для разработки описаны в [AGENTS.md](./AGENTS.md).

## Лицензия

Kern3D — производная работа от [Chili3D](https://github.com/xiangechen/chili3d) (автор xiangechen, 仙阁).
TypeScript-код распространяется по лицензии [AGPL-3.0](./LICENSE), C++-часть (`cpp/`) — LGPL-3.0.
Исходный README оригинального проекта сохранён в [README.chili3d.md](./README.chili3d.md).

Шрифт Montserrat в логотипе распространяется по лицензии SIL Open Font License
([branding/kern3d-logo/final/Montserrat-OFL.txt](./branding/kern3d-logo/final/Montserrat-OFL.txt)).
