const n=require('nodemailer');
const t=n.createTransport({host:process.env.SMTP_HOST,port:+process.env.SMTP_PORT,secure:process.env.SMTP_SECURE==='true',auth:{user:process.env.SMTP_USER,pass:process.env.SMTP_PASS}});
t.verify().then(()=>console.log('SMTP OK')).catch(e=>console.error('SMTP FAIL:',e.message));
