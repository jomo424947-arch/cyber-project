; Custom NSIS Installer Script for CCMS — Automatic LAN Firewall Rules
; Opens TCP 5000 (Local LAN Server & SSE Realtime) and UDP 41234 (LAN Auto-Discovery)
; silently during installation so multi-device offline cafés work Plug & Play.

!macro customInstall
  ; Remove stale rules if upgrading so duplicates never accumulate
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="CCMS Local Network (TCP 5000)"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="CCMS LAN Discovery (UDP 41234)"'

  ; Allow inbound LAN traffic on TCP 5000 and UDP 41234 (Private & Domain profiles + LocalSubnet)
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="CCMS Local Network (TCP 5000)" dir=in action=allow protocol=TCP localport=5000 remoteip=LocalSubnet enable=yes'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="CCMS LAN Discovery (UDP 41234)" dir=in action=allow protocol=UDP localport=41234 remoteip=LocalSubnet enable=yes'
!macroend

!macro customUnInstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="CCMS Local Network (TCP 5000)"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="CCMS LAN Discovery (UDP 41234)"'
!macroend
