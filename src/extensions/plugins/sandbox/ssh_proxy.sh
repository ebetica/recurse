# ssh's ProxyCommand: reach host $1, port $2 through the proxy in HTTPS_PROXY.
proxy=${HTTPS_PROXY#*://}
login=${proxy%@*} address=${proxy##*@}
address=${address%/}
exec 3<>"/dev/tcp/${address%:*}/${address##*:}" || exit 1
printf 'CONNECT %s:%s HTTP/1.1\r\nHost: %s:%s\r\nProxy-Authorization: Basic %s\r\n\r\n' \
  "$1" "$2" "$1" "$2" "$(printf %s "$login" | base64 | tr -d '\n')" >&3
IFS= read -r status <&3
case $status in
*" 200 "*) ;;
*) echo "$1: ${status#* }" >&2; exit 1 ;;
esac
while IFS= read -r line <&3 && [ "$line" != $'\r' ]; do :; done
cat <&3 &
cat >&3
wait
