// Optional "Also on YouTube" link: stays hidden until a URL is set here.
const YOUTUBE_URL = "https://www.youtube.com/watch?v=WxHrFILki8Y";
if (YOUTUBE_URL) { const a = document.getElementById("ytLink"); a.href = YOUTUBE_URL; a.hidden = false; }
