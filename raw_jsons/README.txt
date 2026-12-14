Coloca aquí los archivos exportados de TikTok de tus amigos renombrados con su nombre, por ejemplo:

  Pablo.json
  Sergio.json
  Adriana.json
  Lucia.json

Luego ejecuta desde la raíz del repositorio:

  python scripts/build_data.py
  # O con validación de vídeos públicos vía oEmbed:
  python scripts/build_data.py --validate

Por privacidad, raw_jsons/*.json está incluido en .gitignore para que nunca se suban
por accidente los archivos completos user_data_tiktok.json al repositorio público.
